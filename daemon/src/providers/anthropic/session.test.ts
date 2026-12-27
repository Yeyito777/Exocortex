import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { isDetachedTurnError } from "../../abort";
import { getConversationTasks, stopBackgroundTask } from "../../conversation-activity";
import * as queueStore from "../../message-queue";
import type { ApiMessage } from "../../messages";
import type { ProviderRound, QueuedInput, QueuedInputOffers, QueuedInputSource, StreamCallbacks } from "../types";
import {
  claudeSessionKey,
  closeAllClaudeCodeSessions,
  configureClaudeCodeSessions,
  getClaudeCodeSession,
  openClaudeCodeSession,
  type ClaudeCodeSession,
  type ClaudeRuntime,
  deliveryKey,
  historyMark,
} from "./session";
import type { ClaudeRelay } from "./relay-client";
import type { RelayHello, RelayResumePoint } from "./relay-protocol";
import type { HostToolBinding } from "./host-tools";
import { claudeSessionDir } from "./session-reminders";
import { createClaudeStreamState } from "./stream";
import { buildClaudeUserContent, planClaudePrompt } from "./prompt";

const SESSION = "22222222-2222-2222-2222-222222222222";
const KEY = claudeSessionKey("claude-opus-5-5", "high", "/work");

/** Stands in for a Claude Code process: records what it is sent, emits what a test scripts. */
class FakeRuntime implements AsyncIterable<unknown> {
  prompts: SDKUserMessage[] = [];
  interrupts = 0;
  interruptOptions: unknown[] = [];
  withdrawn: string[] = [];
  /** What cancelAsyncMessage answers: false once Claude Code has taken the message in. */
  withdrawable = true;
  stopped: string[] = [];
  closed = false;
  private queue: unknown[] = [];
  private notify: (() => void) | null = null;

  constructor(input: AsyncIterable<SDKUserMessage>) {
    void (async () => {
      for await (const message of input) this.prompts.push(message);
    })();
  }

  emit(...messages: unknown[]): void {
    this.queue.push(...messages);
    this.notify?.();
  }

  /** Resolve once the session asks for another frame after this batch. */
  async flush(): Promise<void> {
    return new Promise<void>(resolve => this.emit(resolve));
  }

  async interrupt(options?: unknown) {
    this.interrupts++;
    this.interruptOptions.push(options);
    return { still_queued: [] };
  }

  async cancelAsyncMessage(uuid: string) {
    this.withdrawn.push(uuid);
    return this.withdrawable;
  }

  /** Whether stopTask fails after accepting the request. */
  stopFails = false;

  async stopTask(taskId: string) {
    this.stopped.push(taskId);
    if (this.stopFails) throw new Error("no such task");
  }

  moved: Array<string | undefined> = [];
  /** Whether backgroundTasks fails after accepting the request. */
  moveFails = false;

  /** What backgroundTasks answers: false when it found no foreground task. */
  moves = true;

  async backgroundTasks(toolUseId?: string) {
    this.moved.push(toolUseId);
    if (this.moveFails) throw new Error("background tasks are disabled");
    return this.moves;
  }

  close(): void {
    this.closed = true;
    this.notify?.();
  }

  async *[Symbol.asyncIterator]() {
    while (!this.closed) {
      if (this.queue.length > 0) {
        const frame = this.queue.shift();
        if (typeof frame === "function") frame();
        else yield frame;
        continue;
      }
      await new Promise<void>((resolve) => { this.notify = resolve; });
      this.notify = null;
    }
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const init = { type: "system", subtype: "init", session_id: SESSION };
const text = (uuid: string, value: string) => ({ type: "assistant", uuid, session_id: SESSION, parent_tool_use_id: null, message: { content: [{ type: "text", text: value }] } });
const call = (uuid: string, id: string, command: string) => ({ type: "assistant", uuid, session_id: SESSION, parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
const output = (uuid: string, id: string, value: string) => ({ type: "user", uuid, session_id: SESSION, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: value, is_error: false }] } });
const result = (promptUuid: string | null, origin?: string) => ({
  type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", session_id: SESSION,
  ...(promptUuid ? { user_message_uuid: promptUuid, user_message_uuids: [promptUuid] } : {}),
  ...(origin ? { origin: { kind: origin } } : {}),
});
const lifecycle = (uuid: string, state: string) => ({ type: "command_lifecycle", command_uuid: uuid, state, session_id: SESSION });
const answered = (...promptUuids: string[]) => ({ ...result(promptUuids[0]), user_message_uuids: promptUuids });
const tasks = (...live: Array<{ id: string; description: string; type?: string; parent?: string }>) => ({
  type: "system", subtype: "background_tasks_changed", session_id: SESSION,
  tasks: live.map(task => ({
    task_id: task.id, task_type: task.type ?? "local_bash", description: task.description,
    ...(task.parent ? { parent_task_id: task.parent } : {}),
  })),
});
/** Claude Code registering a running tool call's task, about 3 s after it starts. */
const foregroundTask = (id: string, toolUseId: string) => ({
  type: "system", subtype: "task_started", session_id: SESSION, task_id: id, tool_use_id: toolUseId,
  is_backgrounded: false, task_type: "local_bash", description: id,
});
const toolCall = (uuid: string, id: string, name: string, input: Record<string, unknown>, parent: string | null = null) => ({
  type: "assistant", uuid, session_id: SESSION, parent_tool_use_id: parent, message: { content: [{ type: "tool_use", id, name, input }] },
});
/** Claude Code starting a main-thread model call. */
const callStart = { type: "stream_event", session_id: SESSION, parent_tool_use_id: null, event: { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } } };
/** The result of a turn Claude Code started to answer one finished task run. */
const answering = (runId: string) => ({ ...result(null), origin: { kind: "task-notification", runId } });
const finished = (id: string) => ({
  type: "system", subtype: "task_notification", session_id: SESSION, task_id: id, status: "completed",
  summary: `Background command "${id}" completed (exit code 0)`, output_file: `/tmp/tasks/${id}.output`,
});

const callbacks = (rounds: ProviderRound[] = []): StreamCallbacks => ({
  onText: () => {},
  onThinking: () => {},
  onProviderRound: (round) => rounds.push(round),
});

/** Stands in for the turn's queue: next-turn messages a test queues, edits and removes. */
class FakeQueue implements QueuedInputSource {
  entries: QueuedInput[] = [];
  private listeners = new Set<() => void>();
  pending() {
    return this.entries.map(entry => ({ ...entry }));
  }
  offers?: QueuedInputOffers;
  subscribe(listener: () => void, offers?: QueuedInputOffers) {
    this.offers = offers;
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); this.offers = undefined; };
  }
  get subscribed() {
    return this.listeners.size > 0;
  }
  set(...entries: QueuedInput[]) {
    this.entries = entries;
    for (const listener of this.listeners) listener();
  }
}

/** Callbacks that take queued input in the way the agent loop does, recording the order of events. */
function takingCallbacks(events: string[], rounds: ProviderRound[] = []): StreamCallbacks {
  return {
    ...callbacks(rounds),
    onProviderRound: (round) => {
      rounds.push(round);
      events.push(`round:${round.messages.map(message => message.role).join(",")}`);
    },
    onQueuedInput: async (inputs) => {
      events.push(`input:${inputs.map(input => input.text).join(",")}`);
      return inputs.map(input => ({ role: "user", content: input.text }));
    },
  };
}

const sentInput = (runtime: FakeRuntime) => runtime.prompts.filter(prompt => prompt.priority === "next");

let convCounter = 0;
const wakes: Array<{ convId: string; text: string; id: string }> = [];
const cancelled: string[] = [];
const changed: string[] = [];
const failedMoves: Array<{ convId: string; reason: string }> = [];

function open() {
  const convId = `claude-session-test-${Date.now()}-${convCounter++}`;
  let runtime: FakeRuntime | null = null;
  let bind!: () => Promise<HostToolBinding>;
  const session = openClaudeCodeSession(convId, KEY, (input, binding) => {
    bind = binding;
    runtime = new FakeRuntime(input);
    return runtime as unknown as ClaudeRuntime;
  });
  return { convId, session, runtime: () => runtime!, bind };
}

/** Stands in for a relay: records the bookkeeping the session reports. */
class FakeRelay {
  commits: Array<{ through: string | null; resume: RelayResumePoint | null; interrupted?: { promptUuid: string | null } }> = [];
  deliveredKeys: string[] = [];
  detached = false;
  terminated = false;
  constructor(readonly hello: RelayHello | null = null) {}
  commit(through: string | null, resume: RelayResumePoint | null, interrupted?: { promptUuid: string | null }) {
    this.commits.push({ through, resume, ...(interrupted ? { interrupted } : {}) });
  }
  delivered(keys: string[]) {
    this.deliveredKeys.push(...keys);
  }
  detach() {
    this.detached = true;
  }
  async terminate() {
    this.terminated = true;
  }
}

function openWithRelay(relay: FakeRelay, resume: RelayResumePoint | null = null) {
  const convId = `claude-session-test-${Date.now()}-${convCounter++}`;
  let runtime: FakeRuntime | null = null;
  const session = openClaudeCodeSession(convId, KEY, (input) => {
    runtime = new FakeRuntime(input);
    return runtime as unknown as ClaudeRuntime;
  }, { relay: relay as unknown as ClaudeRelay, resume: resume ? { ...resume, cwd: "/work" } : null });
  return { convId, session, runtime: () => runtime! };
}

function adoptedHello(overrides: Partial<RelayHello> = {}): RelayHello {
  return {
    event: "hello",
    version: 1,
    pid: 1,
    meta: { convId: "unused", key: KEY, cwd: "/work", hostTools: [], resume: null },
    resume: { sessionId: SESSION, resumeAt: "u1" },
    delivered: [],
    pending: true,
    taskStarts: {},
    ...overrides,
  };
}

function wakeMessage(wake: { text: string; id: string }): ApiMessage {
  return { role: "user", content: wake.text, metadata: { automation: { kind: "background_task_completion", sourceId: wake.id } } as ApiMessage["metadata"] };
}

/** A first turn that leaves background task b1 running. */
async function startBackgroundTask(session: ClaudeCodeSession, runtime: () => FakeRuntime) {
  const state = createClaudeStreamState(callbacks(), "/work", "p1");
  const turn = session.run(state, [{ type: "text", text: "run it in the background" }], undefined, undefined);
  await tick();
  runtime().emit(init, call("a1", "t1", "sleep 20"), tasks({ id: "b1", description: "Sleep 20 seconds" }), output("u1", "t1", "Command running in background with ID: b1."), text("a2", "started"), result("p1"));
  return turn;
}

configureClaudeCodeSessions({
  tasksChanged: (convId) => changed.push(convId),
  wake: async (convId, wakeText, id) => {
    wakes.push({ convId, text: wakeText, id });
  },
  cancelWake: (_convId, id) => cancelled.push(id),
  backgroundFailed: (convId, reason) => failedMoves.push({ convId, reason }),
});

afterEach(() => {
  closeAllClaudeCodeSessions("test cleanup");
  wakes.length = 0;
  cancelled.length = 0;
  changed.length = 0;
  failedMoves.length = 0;
});

test("a reminder in the session file is passed on as the response to it starts, after the round it follows", async () => {
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "claude-config-"));
  try {
    const dir = claudeSessionDir("/work", "main");
    mkdirSync(dir, { recursive: true });
    const remind = (text: string) => appendFileSync(join(dir, `${SESSION}.jsonl`),
      `${JSON.stringify({ type: "attachment", timestamp: new Date().toISOString(), attachment: { type: "silent_turn_reminder", text } })}\n`);
    const seen: string[] = [];
    const { session, runtime } = open();
    const state = createClaudeStreamState({
      ...callbacks(), onProviderRound: () => { seen.push("round"); }, onProviderReminder: text => { seen.push(text); }, onText: text => { seen.push(text); },
    }, "/work", "p1");
    const turn = session.run(state, [{ type: "text", text: "go" }], undefined, undefined);
    await tick();
    runtime().emit(init, callStart, call("a1", "t1", "ls"), output("u1", "t1", "x"));
    // The first response waits for its own look at the file.
    for (let i = 0; i < 400 && !seen.includes("round"); i++) await Bun.sleep(5);
    remind("Say what you're doing.");
    const textDelta = { type: "stream_event", session_id: SESSION, parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } } };
    runtime().emit(callStart, textDelta, text("a2", "done"), result("p1"));
    await turn;
    expect(seen).toEqual(["round", "Say what you're doing.", "done"]);
  } finally {
    if (configDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = configDir;
  }
});

describe("Claude Code processes outliving a turn", () => {
  test("a turn that leaves background tasks keeps its process and shows them as the conversation's tasks", async () => {
    const { convId, session, runtime } = open();
    const first = await startBackgroundTask(session, runtime);

    expect(runtime().prompts.map(prompt => String(prompt.uuid))).toEqual(["p1"]);
    expect(first.text).toBe("started");
    expect(session.isClosed).toBe(false);
    expect(getClaudeCodeSession(convId)).toBe(session);
    expect(getConversationTasks(convId)).toMatchObject([{ id: "b1", kind: "background", title: "Sleep 20 seconds" }]);
    expect(changed).toContain(convId);
    expect(session.canContinue(KEY, { sessionId: SESSION, resumeAt: "a2", cwd: "/work" })).toBe(true);

    expect(stopBackgroundTask("b1", true).result).toBe("stopping");
    await tick();
    expect(runtime().stopped).toEqual(["b1"]);
  });

  test("when a task finishes, the turn Claude Code starts is queued as a wake and shown without sending anything", async () => {
    const { convId, session, runtime } = open();
    await startBackgroundTask(session, runtime);

    runtime().emit(finished("b1"), tasks(), init, text("a3", "It finished."), result(null, "task-notification"));
    await tick();
    expect(getConversationTasks(convId)).toEqual([]);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toContain("[notification] Background task completed: b1");
    expect(wakes[0].text).toContain("Command: Sleep 20 seconds");
    expect(wakes[0].text).toContain("Output: /tmp/tasks/b1.output");

    expect(session.planInput([wakeMessage(wakes[0])])).toEqual({ kind: "wake" });
    const shown = await session.run(createClaudeStreamState(callbacks(), "/work", null), null, undefined, undefined);
    expect(shown.text).toBe("It finished.");
    expect(runtime().prompts).toHaveLength(1);
    expect(session.canContinue(KEY, { sessionId: SESSION, resumeAt: "a3", cwd: "/work" })).toBe(true);
  });

  test("a changed system prompt starts a new process, but not while the old one has work running", async () => {
    const { session, runtime } = open();
    const edited = "Edited app instructions";
    await startBackgroundTask(session, runtime);
    expect(session.systemMatches("")).toBe(true);
    expect(session.systemMatches(edited)).toBe(false);
    // A new process would stop the background task.
    expect(session.canContinue(KEY, { sessionId: SESSION, resumeAt: "a2", cwd: "/work" }, [], edited)).toBe(true);

    runtime().emit(finished("b1"), tasks(), init, text("a3", "It finished."), result(null, "task-notification"));
    await tick();
    // Nor before it has shown the turn Claude Code started for it.
    expect(session.canContinue(KEY, { sessionId: SESSION, resumeAt: "a2", cwd: "/work" }, [], edited)).toBe(true);
    await session.run(createClaudeStreamState(callbacks(), "/work", null), null, undefined, undefined);
    expect(session.canContinue(KEY, { sessionId: SESSION, resumeAt: "a3", cwd: "/work" }, [], "")).toBe(true);
    expect(session.canContinue(KEY, { sessionId: SESSION, resumeAt: "a3", cwd: "/work" }, [], edited)).toBe(false);
  });

  test("a finished background agent is reported like an Exocortex subagent; the commands it ran stay its own", async () => {
    const { convId, session, runtime } = open();
    const state = createClaudeStreamState(callbacks(), "/work", "p1");
    const turn = session.run(state, [{ type: "text", text: "spawn an agent" }], undefined, undefined);
    await tick();
    const agent = { id: "a1", description: "JS engine core", type: "local_agent" };
    const command = { id: "b2", description: "Run engine tests", parent: "a1" };
    runtime().emit(init, tasks(agent), tasks(agent, command), text("a2", "spawned"), result("p1"));
    await turn;
    expect(getConversationTasks(convId)).toMatchObject([
      { id: "a1", kind: "background", title: "JS engine core", toolName: "Agent" },
      { id: "b2", kind: "background", title: "Run engine tests", toolName: "Bash" },
    ]);

    runtime().emit(
      finished("b2"),
      tasks(agent),
      { ...finished("a1"), summary: "The engine runs every test." },
      tasks(),
      init,
      text("a3", "The agent is done."),
      result(null, "task-notification"),
    );
    await tick();
    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toBe([
      "[notification] Agent completed: a1",
      "Task: JS engine core",
      "",
      "Result:",
      "The engine runs every test.",
      "",
      "Output: /tmp/tasks/a1.output",
    ].join("\n"));
  });

  test("a task Claude Code renames is renamed in the conversation's tasks without restarting its clock", async () => {
    const { convId, session, runtime } = open();
    await startBackgroundTask(session, runtime);
    const [before] = getConversationTasks(convId);
    await new Promise(resolve => setTimeout(resolve, 5));
    runtime().emit(tasks({ id: "b1", description: "Sleep twenty seconds" }));
    await tick();
    expect(getConversationTasks(convId)).toEqual([{ ...before, title: "Sleep twenty seconds" }]);
  });

  test("each turn Claude Code starts by itself gets its own wake, even when they queue up", async () => {
    const { session, runtime } = open();
    const state = createClaudeStreamState(callbacks(), "/work", "p1");
    const first = session.run(state, [{ type: "text", text: "start two" }], undefined, undefined);
    await tick();
    runtime().emit(init, tasks({ id: "b1", description: "build" }, { id: "b2", description: "test" }), text("a1", "started"), result("p1"));
    await first;

    runtime().emit(finished("b1"), init, text("a2", "Build done."), result(null, "task-notification"), finished("b2"), init, text("a3", "Tests done."), result(null, "task-notification"));
    await tick();
    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toContain("completed: b1");

    expect((await session.run(createClaudeStreamState(callbacks(), "/work", null), null, undefined, undefined)).text).toBe("Build done.");
    expect(wakes).toHaveLength(2);
    expect(wakes[1].text).toContain("completed: b2");
    expect(wakes[1].text).not.toContain("b1");
    expect((await session.run(createClaudeStreamState(callbacks(), "/work", null), null, undefined, undefined)).text).toBe("Tests done.");
  });

  test("tasks that finish together are each shown with the turn that answers them", async () => {
    const { session, runtime } = open();
    const first = session.run(createClaudeStreamState(callbacks(), "/work", "p1"), [{ type: "text", text: "start two" }], undefined, undefined);
    await tick();
    const one = { id: "a1", description: "Agent one", type: "local_agent" };
    const two = { id: "a2", description: "Agent two", type: "local_agent" };
    runtime().emit(init, tasks(one, two), text("a0", "started"), result("p1"));
    await first;

    runtime().emit(
      { ...finished("a1"), run_id: "r1", summary: "One is done." }, tasks(two),
      { ...finished("a2"), run_id: "r2", summary: "Two is done." }, tasks(),
      init, text("t1", "Noted one."), answering("r1"),
      init, text("t2", "Noted two."), answering("r2"),
    );
    await tick();
    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toContain("[notification] Agent completed: a1");
    expect(wakes[0].text).not.toContain("a2");

    expect((await session.run(createClaudeStreamState(callbacks(), "/work", null), null, undefined, undefined)).text).toBe("Noted one.");
    expect(wakes).toHaveLength(2);
    expect(wakes[1].text).toContain("[notification] Agent completed: a2");
    expect(wakes[1].text).toContain("Two is done.");
    expect((await session.run(createClaudeStreamState(callbacks(), "/work", null), null, undefined, undefined)).text).toBe("Noted two.");
  });

  test("a task finishing during a turn Claude Code started is shown with the next one", async () => {
    const { session, runtime } = open();
    const first = session.run(createClaudeStreamState(callbacks(), "/work", "p1"), [{ type: "text", text: "start two" }], undefined, undefined);
    await tick();
    runtime().emit(init, tasks({ id: "b1", description: "build" }, { id: "b2", description: "test" }), text("a1", "started"), result("p1"));
    await first;

    runtime().emit(
      { ...finished("b1"), run_id: "r1" }, tasks({ id: "b2", description: "test" }), init,
      { ...finished("b2"), run_id: "r2" }, tasks(), text("t1", "Build done."), answering("r1"),
      init, text("t2", "Tests done."), answering("r2"),
    );
    await tick();
    expect(wakes[0].text).toContain("completed: b1");
    await session.run(createClaudeStreamState(callbacks(), "/work", null), null, undefined, undefined);
    expect(wakes).toHaveLength(2);
    expect(wakes[1].text).toContain("completed: b2");
    expect(wakes[1].text).toContain("Command: test");
  });

  test("a task finishing after a prompted turn's last model call is shown with the turn that answers it", async () => {
    const { session, runtime } = open();
    const turn = session.run(createClaudeStreamState(callbacks(), "/work", "p1"), [{ type: "text", text: "spawn" }], undefined, undefined);
    await tick();
    runtime().emit(
      init, callStart, call("a1", "t1", "make &"), tasks({ id: "b1", description: "Quick build" }), output("u1", "t1", "started b1"),
      callStart, { ...finished("b1"), run_id: "r1" }, tasks(), text("a2", "Started."), result("p1"),
    );
    await turn;
    runtime().emit(init, text("a3", "The build finished."), answering("r1"));
    await tick();
    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toContain("completed: b1");
  });

  test("a task a running turn took in is not shown as the reason for a later turn", async () => {
    const { session, runtime } = open();
    const turn = session.run(createClaudeStreamState(callbacks(), "/work", "p1"), [{ type: "text", text: "spawn" }], undefined, undefined);
    await tick();
    runtime().emit(
      init, callStart, call("a1", "t1", "make &"), tasks({ id: "b1", description: "Quick build" }, { id: "b2", description: "Slow test" }),
      output("u1", "t1", "started"), { ...finished("b1"), run_id: "r1" }, tasks({ id: "b2", description: "Slow test" }),
      callStart, text("a2", "The build already finished."), result("p1"),
    );
    await turn;
    runtime().emit({ ...finished("b2"), run_id: "r2" }, tasks(), init, text("a3", "Tests done."), answering("r2"));
    await tick();
    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toContain("completed: b2");
    expect(wakes[0].text).not.toContain("b1");
  });

  test("a task Exocortex stopped is never shown as the reason for a turn", async () => {
    const { session, runtime } = open();
    const first = session.run(createClaudeStreamState(callbacks(), "/work", "p1"), [{ type: "text", text: "start two" }], undefined, undefined);
    await tick();
    runtime().emit(init, tasks({ id: "b1", description: "build" }, { id: "b2", description: "test" }), text("a1", "started"), result("p1"));
    await first;

    expect(stopBackgroundTask("b1", true).result).toBe("stopping");
    // Claude Code reports the stop by the task's description but starts no turn for it.
    runtime().emit({ ...finished("b1"), status: "stopped", run_id: "r1", summary: "build" }, tasks({ id: "b2", description: "test" }));
    runtime().emit({ ...finished("b2"), run_id: "r2" }, tasks(), init, text("t2", "Tests done."), answering("r2"));
    await tick();
    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toContain("completed: b2");
    expect(wakes[0].text).not.toContain("b1");
  });

  test("a command Claude Code stopped by itself is shown with the turn it starts for it", async () => {
    const { session, runtime } = open();
    const turn = session.run(createClaudeStreamState(callbacks(), "/work", "p1"), [{ type: "text", text: "spawn" }], undefined, undefined);
    await tick();
    const summary = 'Background command "Wait for tests" was stopped after reaching its background time limit';
    runtime().emit(
      init, callStart, call("a1", "t1", "wait-for-tests &"), tasks({ id: "b1", description: "Wait for tests" }), output("u1", "t1", "started b1"),
      callStart, { ...finished("b1"), status: "stopped", run_id: "r1", summary }, tasks(), text("a2", "Started."), result("p1"),
    );
    await turn;
    runtime().emit(init, text("a3", "It hit its time limit."), answering("r1"));
    await tick();
    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toBe([
      "[notification] Background task stopped: b1",
      "Command: Wait for tests",
      `Status: ${summary}`,
      "Output: /tmp/tasks/b1.output",
    ].join("\n"));
  });

  test("a stop Claude Code fails to carry out leaves the task running and stoppable", async () => {
    const { session, runtime } = open();
    await startBackgroundTask(session, runtime);
    runtime().stopFails = true;
    expect(stopBackgroundTask("b1", true).result).toBe("stopping");
    await tick();
    expect(stopBackgroundTask("b1", true).result).toBe("stopping");
    expect(runtime().stopped).toEqual(["b1", "b1"]);
  });

  test("a message to a background agent names it, even after the agent finished", async () => {
    const { session, runtime } = open();
    const first = session.run(createClaudeStreamState(callbacks(), "/work", "p1"), [{ type: "text", text: "spawn" }], undefined, undefined);
    await tick();
    runtime().emit(init, tasks({ id: "a1", description: "JS engine core", type: "local_agent" }), text("a0", "spawned"), result("p1"));
    await first;
    runtime().emit({ ...finished("a1"), run_id: "r1" }, tasks(), init, text("t1", "Agent done."), answering("r1"));
    await tick();
    await session.run(createClaudeStreamState(callbacks(), "/work", null), null, undefined, undefined);

    const rounds: ProviderRound[] = [];
    const turn = session.run(createClaudeStreamState(callbacks(rounds), "/work", "p2"), [{ type: "text", text: "ask it again" }], undefined, undefined);
    await tick();
    runtime().emit(
      init,
      { type: "assistant", uuid: "m1", session_id: SESSION, parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "s1", name: "SendMessage", input: { to: "a1", summary: "One more thing", message: "…" } }] } },
      output("m2", "s1", "Message queued for delivery to a1 at its next tool round."),
      text("m3", "Sent."),
      result("p2"),
    );
    await turn;
    expect(rounds[0].blocks[0]).toMatchObject({ type: "tool_call", summary: "One more thing --to JS engine core" });
  });

  test("later prompts go into the running process, without the notifications it raised itself", async () => {
    const { session, runtime } = open();
    await startBackgroundTask(session, runtime);
    runtime().emit(finished("b1"), init, text("a3", "It finished."), result(null, "task-notification"));
    await tick();
    await session.run(createClaudeStreamState(callbacks(), "/work", null), null, undefined, undefined);

    const deploy: ApiMessage = { role: "user", content: "now deploy" };
    const input = session.planInput([wakeMessage(wakes[0]), deploy]);
    expect(input).toEqual({ kind: "prompt", content: [{ type: "text", text: "now deploy" }], messages: [deploy] });
    expect(session.planInput([wakeMessage(wakes[0])])).toEqual({ kind: "none" });
  });

  test("a prompt turn shows work Claude Code started before it and withdraws that wake", async () => {
    const { session, runtime } = open();
    await startBackgroundTask(session, runtime);
    runtime().emit(finished("b1"), init, text("a3", "It finished."));
    await tick();
    expect(wakes).toHaveLength(1);

    const turn = session.run(createClaudeStreamState(callbacks(), "/work", "p2"), [{ type: "text", text: "status?" }], undefined, undefined);
    await tick();
    expect(cancelled).toEqual([wakes[0].id]);
    runtime().emit(result(null, "task-notification"), init, text("a4", "All done."), result("p2"));
    const shown = await turn;
    expect(shown.text).toBe("It finished.\n\nAll done.");
    expect(runtime().prompts.map(prompt => String(prompt.uuid))).toEqual(["p1", "p2"]);
  });

  test("an interrupt with background tasks running stops only the turn and drops the rest of it", async () => {
    const { session, runtime } = open();
    await startBackgroundTask(session, runtime);

    const rounds: ProviderRound[] = [];
    const controller = new AbortController();
    const turn = session.run(createClaudeStreamState(callbacks(rounds), "/work", "p2"), [{ type: "text", text: "sleep 8" }], undefined, controller.signal);
    await tick();
    runtime().emit(init, call("a3", "t2", "sleep 8"));
    await tick();
    controller.abort();
    await expect(turn).rejects.toThrow();
    expect(runtime().interrupts).toBe(1);
    expect(session.isClosed).toBe(false);
    // The running call is kept with an interrupted result.
    expect(rounds.at(-1)?.messages.at(-1)).toMatchObject({ role: "user", content: [{ tool_use_id: "t2", is_error: true }] });

    runtime().emit(output("u3", "t2", "The user doesn't want to proceed with this tool use."), { ...result("p2"), subtype: "error_during_execution", is_error: true });
    await tick();
    expect(wakes).toHaveLength(0);

    const next = session.run(createClaudeStreamState(callbacks(), "/work", "p3"), [{ type: "text", text: "go on" }], undefined, undefined);
    await tick();
    runtime().emit(init, text("a4", "ok"), result("p3"));
    expect((await next).text).toBe("ok");
  });

  test("an interrupt without background tasks keeps the process for a steering message", async () => {
    const { session, runtime } = open();
    const controller = new AbortController();
    const turn = session.run(createClaudeStreamState(callbacks(), "/work", "p1"), [{ type: "text", text: "write a long essay" }], undefined, controller.signal);
    await tick();
    runtime().emit(init, text("a1", "Once upon"));
    await tick();
    controller.abort();
    await expect(turn).rejects.toThrow();
    expect(runtime().interrupts).toBe(1);
    expect(session.isClosed).toBe(false);

    // The steering turn's prompt follows the interrupted turn's result.
    const steer = session.run(createClaudeStreamState(callbacks(), "/work", "p2"), [{ type: "text", text: "make it short" }], undefined, undefined);
    await tick();
    runtime().emit({ ...result("p1"), subtype: "error_during_execution", is_error: true }, init, text("a2", "Short."), result("p2"));
    expect((await steer).text).toBe("Short.");
    expect(runtime().prompts.map(prompt => String(prompt.uuid))).toEqual(["p1", "p2"]);
  });

  test("a subagent's late messages cannot replace the main process or its resume session", async () => {
    const { session, runtime } = open();
    const state = createClaudeStreamState(callbacks(), "/work", "p1");
    const turn = session.run(state, "first", undefined, undefined);
    runtime().emit(init, text("a1", "Answer."), {
      ...text("child", "Other."), session_id: "child-session", parent_tool_use_id: "agent",
    });
    await runtime().flush();
    const held = session.heldSessionIds;
    runtime().emit({ ...result("p1"), session_id: undefined });
    const done = await turn;
    expect(held).toEqual([SESSION]);
    expect(done.text).toBe("Answer.");
    expect(done.assistantProviderData?.anthropic).toMatchObject({ sessionId: SESSION, resumeAt: "a1" });
  });

  test("a child result cannot end the drain of an interrupted turn", async () => {
    const { session, runtime } = open();
    const controller = new AbortController();
    const first = session.run(createClaudeStreamState(callbacks(), "/work", "p1"), "first", undefined, controller.signal);
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    const next = session.run(createClaudeStreamState(callbacks(), "/work", "p2"), "next", undefined, undefined);
    runtime().emit(
      { ...result(null), parent_tool_use_id: "agent" },
      text("a1", "Discard me."), result("p1"),
      init, text("a2", "Only this."), result("p2"),
    );
    expect((await next).text).toBe("Only this.");
  });

  test.each(["before", "after"])("an interrupt rejection can only close the process until its result arrives (%s)", async when => {
    const { session, runtime } = open();
    const interrupt = Promise.withResolvers<never>();
    runtime().interrupt = () => interrupt.promise;
    const controller = new AbortController();
    const turn = session.run(createClaudeStreamState(callbacks(), "/work", "p1"), "first", undefined, controller.signal);
    controller.abort();
    await expect(turn).rejects.toMatchObject({ name: "AbortError" });

    const next = session.run(createClaudeStreamState(callbacks(), "/work", "p2"), "follow up", undefined, undefined);
    if (when === "after") {
      runtime().emit(result("p1"), init);
      await runtime().flush();
    }
    interrupt.reject(new Error("interrupt failed"));
    if (when === "before") {
      await expect(next).rejects.toThrow("interrupt failed");
      expect(session.isClosed).toBe(true);
    } else {
      runtime().emit(text("a2", "OK."), result("p2"));
      expect((await next).text).toBe("OK.");
      expect(session.isClosed).toBe(false);
    }
  });

  test.each(["ended", "still pending"])("a second stop replaces the first interrupt deadline (%s)", async status => {
    jest.useFakeTimers({ now: Date.now() });
    try {
      const { session, runtime } = open();
      const first = Promise.withResolvers<never>();
      const interrupt = runtime().interrupt.bind(runtime());
      runtime().interrupt = () => first.promise;
      for (const prompt of ["p1", "p2"]) {
        const controller = new AbortController();
        const turn = session.run(createClaudeStreamState(callbacks(), "/work", prompt), prompt, undefined, controller.signal);
        controller.abort();
        await expect(turn).rejects.toMatchObject({ name: "AbortError" });
        runtime().interrupt = interrupt;
        jest.advanceTimersByTime(10_000);
      }
      first.reject(new Error("late rejection"));
      await first.promise.catch(() => {});
      expect(session.isClosed).toBe(false);
      runtime().emit(result("p1"));
      if (status === "ended") runtime().emit(result("p2"));
      await runtime().flush();
      const next = session.run(createClaudeStreamState(callbacks(), "/work", "p3"), "continue", undefined, undefined);
      jest.advanceTimersByTime(10_001);
      expect(session.isClosed).toBe(false);
      jest.advanceTimersByTime(10_000);
      if (status === "still pending") {
        await expect(next).rejects.toThrow("exited before finishing");
        expect(session.isClosed).toBe(true);
        return;
      }
      runtime().emit(init, text("a3", "OK."), result("p3"));
      expect((await next).text).toBe("OK.");
    } finally {
      jest.useRealTimers();
    }
  });

  test.each(["success", "failure", "EOF"])("the end of a turn stops its host tools without aborting the caller (%s)", async end => {
    const { session, runtime, bind } = open();
    const controller = new AbortController();
    const turn = session.run(createClaudeStreamState(callbacks(), "/work", "p1"), "go", async () => [], controller.signal);
    const binding = await bind();
    expect(binding.signal?.aborted).toBe(false);
    if (end === "EOF") runtime().close();
    else runtime().emit({ ...result("p1"), is_error: end === "failure" });
    if (end === "success") await turn;
    else await expect(turn).rejects.toThrow();
    expect(binding.signal?.aborted).toBe(true);
    expect(controller.signal.aborted).toBe(false);
  });

  test.each(["EOF", "failure", "stop", "delivered"])("an executed host tool keeps its result if the SDK loses the echo (%s)", async end => {
    const { session, runtime, bind } = open();
    const rounds: ProviderRound[] = [];
    const completed: string[] = [];
    const state = createClaudeStreamState({
      ...callbacks(rounds), onToolResult: block => { completed.push(block.output); },
    }, "/work", "p1");
    const image = { id: "a".repeat(64), mediaType: "image/png" as const, width: 4, height: 5, sizeBytes: 10 };
    const reply = { toolCallId: "t1", toolName: "attach", output: "Attached.", isError: false, attachments: [image] };
    const controller = new AbortController();
    const turn = session.run(state, "go", async () => [reply], controller.signal);
    const input = { paths: ["fixture.png"] };
    runtime().emit(init, toolCall("a1", "t1", "mcp__exocortex__attach", input), call("a2", "t2", "pending"));
    await runtime().flush();
    const host = await bind();
    await host.execute([{ id: "t1", name: "attach", input }], host.signal);
    if (end === "delivered") {
      runtime().emit(output("u1", "t1", "SDK echo"));
      await runtime().flush();
    }
    if (end === "failure") runtime().emit({ ...result("p1"), is_error: true, errors: ["lost process"] });
    else if (end === "stop") controller.abort();
    else runtime().close();
    await expect(turn).rejects.toThrow();
    const expected = end === "delivered" ? "SDK echo" : reply.output;
    expect(completed).toEqual([expected, "Interrupted before this tool call finished."]);
    expect(rounds).toHaveLength(1);
    expect(rounds[0].messages[1].content).toMatchObject([
      { tool_use_id: "t1", content: expected, is_error: false, ...(end === "delivered" ? {} : { attachments: [image] }) },
      { tool_use_id: "t2", is_error: true },
    ]);
    expect(rounds[0].messages[1].providerData).toBeUndefined();
  });

  test.each([false, true])("a known host reply with a lost SDK echo precedes the final answer (assistant=%s)", async assistant => {
    const { session, runtime, bind } = open();
    const rounds: ProviderRound[] = [];
    const state = createClaudeStreamState(callbacks(rounds), "/work", "p1");
    const turn = session.run(state, "go", async () => [{ toolCallId: "t", toolName: "exo", output: "Failed.", isError: true }], undefined);
    runtime().emit(init, text("before", "Checking."), toolCall("a1", "t", "mcp__exocortex__exo", {}));
    await runtime().flush();
    const host = await bind();
    await host.execute([{ id: "t", name: "exo", input: {} }], host.signal);
    if (assistant) runtime().emit(text("a2", "No luck."));
    runtime().emit({ ...result("p1"), result: "No luck." });
    const done = await turn;
    const messages = [...rounds.flatMap(round => round.messages), ...done.transcriptMessages!];
    expect(messages).toMatchObject([
      { role: "assistant", content: [{ type: "text", text: "Checking." }, { type: "tool_use", id: "t" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "Failed.", is_error: true }] },
      { role: "assistant", content: [{ type: "text", text: "No luck." }] },
    ]);
    expect(messages[1].providerData).toBeUndefined();
    expect(done.assistantProviderData?.anthropic?.resumeAt).toBe(assistant ? "a2" : undefined);
    expect([...rounds.flatMap(round => round.blocks), ...done.blocks].map(block => block.type)).toEqual(["text", "tool_call", "tool_result", "text"]);
    expect(done.text).toEndWith("No luck.");
  });

  test.each(["same frame", "same message id", "no ids"])("prose beside a host call is not the missing answer (%s)", async shape => {
    const { session, runtime, bind } = open();
    const rounds: ProviderRound[] = [];
    const state = createClaudeStreamState(callbacks(rounds), "/work", "p1");
    const turn = session.run(state, "go", async () => [{ toolCallId: "t", toolName: "exo", output: "OK.", isError: false }], undefined);
    const tool = toolCall("tool", "t", "mcp__exocortex__exo", {}).message.content[0];
    const note = { type: "text", text: "Checking." };
    runtime().emit(init, {
      type: "assistant", uuid: "first", message: { id: shape === "no ids" ? undefined : "msg1", content: shape === "same frame" ? [tool, note] : [tool] },
    });
    await runtime().flush();
    const host = await bind();
    await host.execute([{ id: "t", name: "exo", input: {} }], host.signal);
    if (shape === "same message id") runtime().emit({ type: "assistant", uuid: "note", message: { id: "msg1", content: [note] } });
    if (shape === "no ids") runtime().emit(text("note", note.text));
    runtime().emit({ ...result("p1"), result: "Finished." });
    const done = await turn;
    const messages = [...rounds.flatMap(round => round.messages), ...done.transcriptMessages!];
    expect(messages).toMatchObject([
      { role: "assistant", content: [{ ...tool, name: "exo" }, note] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "OK." }] },
      { role: "assistant", content: [{ type: "text", text: "Finished." }] },
    ]);
    expect(done.assistantProviderData).toBeUndefined();
    expect([...rounds.flatMap(round => round.blocks), ...done.blocks].map(block => block.type)).toEqual(["tool_call", "text", "tool_result", "text"]);
  });

  test.each(["echoed", "lost"])("an id-less prose frame cannot preempt a later tool echo (%s)", async echo => {
    const { session, runtime, bind } = open();
    const rounds: ProviderRound[] = [];
    const results: string[] = [];
    const state = createClaudeStreamState({
      ...callbacks(rounds), onToolResult: block => { results.push(block.output); },
    }, "/work", "p1");
    const turn = session.run(state, "go", async () => [{ toolCallId: "t", toolName: "exo", output: "host", isError: false }], undefined);
    runtime().emit(init, toolCall("first", "t", "mcp__exocortex__exo", {}));
    await runtime().flush();
    const host = await bind();
    await host.execute([{ id: "t", name: "exo", input: {} }], host.signal);
    runtime().emit(text("note", "Checking."));
    if (echo === "echoed") runtime().emit(output("u1", "t", "SDK reply"));
    const thinking = { type: "thinking", thinking: "Checked.", signature: "sig" };
    runtime().emit(
      { type: "assistant", uuid: "thought", message: { content: [thinking] } },
      text("answer", "Finished."), { ...result("p1"), result: "Finished." },
    );
    const done = await turn;
    const expected = echo === "echoed" ? "SDK reply" : "host";
    expect(results).toEqual([expected]);
    const messages = [...rounds.flatMap(round => round.messages), ...done.transcriptMessages!];
    expect(messages).toMatchObject([
      { role: "assistant", content: [{ id: "t" }, { type: "text", text: "Checking." }] },
      { role: "user", content: [{ tool_use_id: "t", content: expected }] },
      { role: "assistant", content: [thinking, { type: "text", text: "Finished." }] },
    ]);
    expect(messages[1].providerData?.anthropic?.resumeAt).toBe(echo === "echoed" ? "u1" : undefined);
    expect(done.assistantProviderData?.anthropic?.resumeAt).toBe("answer");
    expect(done.text).toBe("Finished.");
    const followup: ApiMessage = { role: "user", content: "Next." };
    const plan = planClaudePrompt(JSON.parse(JSON.stringify([...messages, followup])), "/work");
    expect(plan.resume?.resumeAt).toBe("answer");
    expect(plan.pending).toEqual([followup]);
  });

  test.each(["message_start", "message id"])("parallel lost host echoes stay in their own round before the next call (%s)", async boundary => {
    const { session, runtime, bind } = open();
    const rounds: ProviderRound[] = [];
    const state = createClaudeStreamState(callbacks(rounds), "/work", "p1");
    const turn = session.run(state, "go", async calls => calls.map(({ id }) => ({
      toolCallId: id, toolName: "exo", output: "done " + id, isError: id === "t2",
    })), undefined);
    const frame = (id: string, msg: string) => {
      const item = toolCall(id, id, "mcp__exocortex__exo", {});
      return { ...item, message: { ...item.message, ...(boundary === "message id" ? { id: msg } : {}) } };
    };
    runtime().emit(init, frame("t1", "msg1"));
    await runtime().flush();
    const host = await bind();
    await host.execute([{ id: "t1", name: "exo", input: {} }], host.signal);
    // A sibling tool can start after the first executor already returned.
    runtime().emit(frame("t2", "msg1"));
    await runtime().flush();
    await host.execute([{ id: "t2", name: "exo", input: {} }], host.signal);
    expect(rounds).toHaveLength(0);
    if (boundary === "message_start") runtime().emit(callStart);
    runtime().emit(frame("t3", "msg2"));
    await runtime().flush();
    await host.execute([{ id: "t3", name: "exo", input: {} }], host.signal);
    const answer = [{ type: "thinking", thinking: "Checked.", signature: "s" }, { type: "text", text: "Done." }];
    if (boundary === "message_start") runtime().emit(callStart);
    runtime().emit(
      ...["D", "o"].map(text => ({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } })),
      { type: "assistant", uuid: "answer", message: { id: "msg3", content: answer } },
      { ...result("p1"), result: "Done." },
    );
    const done = await turn;
    const messages = [...rounds.flatMap(round => round.messages), ...done.transcriptMessages!];
    expect(messages).toMatchObject([
      { role: "assistant", content: [{ id: "t1" }, { id: "t2" }] },
      { role: "user", content: [{ tool_use_id: "t1", content: "done t1" }, { tool_use_id: "t2", content: "done t2", is_error: true }] },
      { role: "assistant", content: [{ id: "t3" }] },
      { role: "user", content: [{ tool_use_id: "t3", content: "done t3" }] },
      { role: "assistant", content: answer },
    ]);
    expect(rounds).toHaveLength(2);
    expect(done.assistantProviderData?.anthropic?.resumeAt).toBe("answer");
    expect([...rounds.flatMap(round => round.blocks), ...done.blocks].map(block => block.type)).toEqual([
      "tool_call", "tool_call", "tool_result", "tool_result", "tool_call", "tool_result", "thinking", "text",
    ]);
    expect(messages.slice(0, -1).every(message => !message.providerData)).toBe(true);
  });

  test.each(["confirmed", "result only", "late reply", "after thinking", "after answer"])("a missing parallel tool reply cannot swallow the next answer (%s)", async delivery => {
    const { session, runtime, bind } = open();
    const rounds: ProviderRound[] = [];
    const replies: string[] = [];
    const state = createClaudeStreamState({
      ...callbacks(rounds), onToolResult: reply => { replies.push(reply.toolCallId); },
    }, "/work", "p1");
    const turn = session.run(state, "go", async () => [{ toolCallId: "local", toolName: "exo", output: "Saved.", isError: false }], undefined);
    const start = (id: string, input_tokens: number) => ({ ...callStart, event: { type: "message_start", message: { id, usage: { input_tokens } } } });
    const usage = (output_tokens: number) => ({ type: "stream_event", event: { type: "message_delta", usage: { output_tokens } } });
    runtime().emit(init, start("tools", 100), {
      type: "assistant", uuid: "a1", message: { id: "tools", content: [
        { type: "tool_use", id: "one", name: "Read", input: { file_path: "/one" } },
        { type: "tool_use", id: "two", name: "Read", input: { file_path: "/two" } },
        { type: "tool_use", id: "local", name: "mcp__exocortex__exo", input: {} },
      ] },
    }, usage(25), output("reply", "two", "Read two."));
    await runtime().flush();
    const host = await bind();
    await host.execute([{ id: "local", name: "exo", input: {} }], host.signal);
    runtime().emit({ ...result("other"), result: "Unrelated." }, start("answer", 120));
    if (delivery === "late reply") runtime().emit(output("late", "one", "Read one."));
    const thinking = { type: "thinking", thinking: "Checked.", signature: "sig" };
    runtime().emit(
      { type: "assistant", uuid: "r", message: { id: "answer", content: [thinking] } },
      { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Fin" } } },
    );
    if (delivery === "after thinking") runtime().emit(output("late", "one", "Read one."));
    if (delivery !== "result only") runtime().emit({ type: "assistant", uuid: "a2", message: { id: "answer", content: [{ type: "text", text: "Finished." }] } });
    if (delivery === "after answer") runtime().emit(output("late", "one", "Read one."));
    runtime().emit(usage(8), { ...result("p1"), result: "Finished." });
    const done = await turn;
    expect(done.text).toBe("Finished.");
    expect(replies.sort()).toEqual(["local", "one", "two"]);
    expect(state.openToolUses.size).toBe(0);
    expect(rounds).toHaveLength(1);
    expect(rounds[0]).toMatchObject({ inputTokens: 100, outputTokens: 25 });
    expect(rounds[0].messages).toHaveLength(2);
    const echoed = delivery !== "confirmed" && delivery !== "result only";
    expect(rounds[0].messages[1].content).toEqual(expect.arrayContaining([
      expect.objectContaining({ tool_use_id: "one", is_error: !echoed, content: echoed ? "Read one." : expect.stringContaining("outcome unknown") }),
      expect.objectContaining({ tool_use_id: "two", is_error: false, content: "Read two." }),
      expect.objectContaining({ tool_use_id: "local", is_error: false, content: "Saved." }),
    ]));
    expect(rounds[0].messages[1].providerData).toBeUndefined();
    expect(done.transcriptMessages).toMatchObject([{ role: "assistant", content: [thinking, { type: "text", text: "Finished." }] }]);
    expect(done.accountedUsage).toMatchObject({ inputTokens: 220, outputTokens: 33, requests: 2 });
    const next: ApiMessage = { role: "user", content: "Next." };
    const plan = planClaudePrompt(JSON.parse(JSON.stringify([...rounds[0].messages, ...done.transcriptMessages!, next])), "/work");
    expect(plan.resume?.resumeAt).toBe(delivery === "result only" ? undefined : "a2");
    expect(session.planInput(plan.pending)).toMatchObject({ kind: "prompt", messages: [next] });
  });

  test("a missing SDK result leaves earlier prose with its tool even without message ids", async () => {
    const { session, runtime } = open();
    const rounds: ProviderRound[] = [];
    const state = createClaudeStreamState(callbacks(rounds), "/work", "p1");
    const turn = session.run(state, "go", undefined, undefined);
    runtime().emit(init, callStart, toolCall("a1", "t", "Read", { file_path: "/one" }), text("note", "Checking."),
      { ...result("p1"), parent_tool_use_id: "child", result: "Child." },
      { ...result("other"), result: "Unrelated." });
    await runtime().flush();
    expect(rounds).toHaveLength(0);
    expect(state.openToolUses.has("t")).toBe(true);
    runtime().emit(callStart, text("a2", "Finished."), { ...result("p1"), result: "Finished." });
    const done = await turn;
    expect(rounds).toHaveLength(1);
    expect(rounds[0].messages).toMatchObject([
      { role: "assistant", content: [{ id: "t" }, { type: "text", text: "Checking." }] },
      { role: "user", content: [{ tool_use_id: "t", is_error: true }] },
    ]);
    expect(done.text).toBe("Finished.");
    expect(done.assistantProviderData?.anthropic?.resumeAt).toBe("a2");
  });

  test.each(["cancelled", "different tool", "different call"])("a host reply cannot resolve an unmatched open call (%s)", async kind => {
    const { session, runtime, bind } = open();
    const rounds: ProviderRound[] = [];
    const state = createClaudeStreamState(callbacks(rounds), "/work", "p1");
    const controller = new AbortController();
    const turn = session.run(state, "go", async () => {
      if (kind === "cancelled") controller.abort();
      return [{ toolCallId: "t", toolName: "exo", output: "Wrong.", isError: false }];
    }, undefined);
    runtime().emit(init, toolCall("a1", "t", "mcp__exocortex__exo", {}));
    await runtime().flush();
    const host = await bind();
    await host.execute([{ id: kind === "different call" ? "other" : "t", name: kind === "different tool" ? "attach" : "exo", input: {} }], controller.signal);
    runtime().close();
    await expect(turn).rejects.toThrow();
    expect(rounds[0].messages[1].content).toMatchObject([
      { tool_use_id: "t", is_error: true, content: "Interrupted before this tool call finished." },
    ]);
  });

  test("requests from a stopped Claude turn cannot borrow the next turn's executor", async () => {
    const { session, runtime, bind } = open();
    const controller = new AbortController();
    const turn = session.run(createClaudeStreamState(callbacks(), "/work", "p1"), "first", async () => [], controller.signal);
    const first = await bind();
    controller.abort("stop");
    expect(first.signal?.reason).toBe("stop");
    await expect(turn).rejects.toMatchObject({ name: "AbortError" });
    const pending = bind().then(() => true, () => false);
    const next = session.run(createClaudeStreamState(callbacks(), "/work", "p2"), "next", async () => [], undefined);
    const during = bind().then(() => true, () => false);
    runtime().emit(result("p1"), init);
    await runtime().flush();
    const current = await bind();
    runtime().emit(text("a2", "OK."), result("p2"));
    expect((await next).text).toBe("OK.");
    expect(await Promise.all([pending, during])).toEqual([false, false]);
    expect(current.signal?.aborted).toBe(true);
  });

  test.each(["lost", "echoed", "mismatched", "child"])("a host reply can arrive before its SDK tool call (%s)", async mode => {
    const { session, runtime, bind } = open();
    const rounds: ProviderRound[] = [];
    const turn = session.run(createClaudeStreamState(callbacks(rounds), "/work", "p1"), "go", async () => [
      { toolCallId: "local", toolName: "exo", output: "Sent.", isError: false },
    ], undefined);
    const host = await bind();
    await host.execute([{ id: "local", name: "exo", input: {} }], host.signal);
    if (mode === "child") runtime().emit({ ...output("reply", "local", "Child."), parent_tool_use_id: "agent" });
    runtime().emit(init, toolCall("call", "local", mode === "mismatched" ? "Read" : "mcp__exocortex__exo", {}));
    if (mode === "echoed") runtime().emit(output("reply", "local", "Echo."));
    await runtime().flush();
    runtime().close();
    await expect(turn).rejects.toThrow("exited before finishing");
    expect(rounds).toHaveLength(1);
    const unmatched = mode === "mismatched" || mode === "child";
    expect(rounds[0].messages[1].content).toMatchObject([{
      tool_use_id: "local", is_error: unmatched,
      content: unmatched ? "Interrupted before this tool call finished." : mode === "echoed" ? "Echo." : "Sent.",
    }]);
  });

  test.each(["lost echo", "received echo", "two saves"])("EOF keeps a completed host reply behind a pending input save (%s)", async mode => {
    const { session, runtime, bind } = open();
    const queue = new FakeQueue();
    queue.set({ id: "one", text: "run it" });
    if (mode === "two saves") queue.set(...queue.pending(), { id: "two", text: "now" });
    const save = Promise.withResolvers<ApiMessage[]>();
    const rounds: ProviderRound[] = [];
    const state = createClaudeStreamState({ ...callbacks(rounds), onQueuedInput: () => save.promise }, "/work", "p1");
    const turn = session.run(state, "go", async () => [
      { toolCallId: "local", toolName: "exo", output: "Sent.", isError: false },
    ], undefined, [], queue);
    const host = await bind();
    runtime().emit(lifecycle("p1", "started"));
    await new Promise<void>(resolve => setImmediate(resolve));
    const inputs = sentInput(runtime());
    expect(inputs.length).toBe(queue.pending().length);
    runtime().emit(...inputs.map(input => lifecycle(String(input.uuid), "started")),
      toolCall("call", "local", "mcp__exocortex__exo", {}));
    await runtime().flush();
    await host.execute([{ id: "local", name: "exo", input: {} }], host.signal);
    if (mode === "received echo") runtime().emit(output("reply", "local", "Echo."));
    await runtime().flush();
    runtime().close();
    await new Promise<void>(resolve => setImmediate(resolve));
    save.resolve([{ role: "user", content: "run it" }]);
    await expect(turn).rejects.toThrow("exited before finishing");
    expect(rounds).toHaveLength(1);
    expect(rounds[0].messages[1].content).toMatchObject([
      { tool_use_id: "local", is_error: false, content: mode === "received echo" ? "Echo." : "Sent." },
    ]);
  });

  test.each(["one", "two", "failed", "end", "EOF"])("Stop preserves received Claude work behind an input save (%s)", async mode => {
    const { session, runtime, bind } = open();
    const queue = new FakeQueue();
    queue.set({ id: "one", text: "send" });
    if (mode === "two") queue.set(...queue.pending(), { id: "two", text: "verify" });
    const save = Promise.withResolvers<void>();
    const controller = new AbortController();
    const events: string[] = [];
    const rounds: ProviderRound[] = [];
    const state = createClaudeStreamState({
      ...takingCallbacks(events, rounds),
      async onQueuedInput(inputs) {
        await save.promise;
        events.push(...inputs.map(input => input.text));
        return inputs.map(input => ({ role: "user", content: input.text }));
      },
    }, "/work", "p1");
    const turn = session.run(state, "go", async () => [
      { toolCallId: "local", toolName: "exo", output: "Sent.", isError: false },
    ], controller.signal, [], queue);
    const host = await bind();
    runtime().emit(lifecycle("p1", "started"));
    await new Promise<void>(resolve => setImmediate(resolve));
    const ids = sentInput(runtime()).map(input => String(input.uuid));
    runtime().emit(...ids.map(id => lifecycle(id, "started")), toolCall("call", "local", "mcp__exocortex__exo", {}));
    await runtime().flush();
    await host.execute([{ id: "local", name: "exo", input: {} }], host.signal);
    if (mode === "end") runtime().emit(output("out", "local", "Sent."), answered("p1", ...ids));
    if (mode === "EOF") runtime().close();
    await new Promise<void>(resolve => setImmediate(resolve));
    controller.abort();
    const interrupts = runtime().interrupts;
    expect(host.signal?.aborted).toBe(true);
    if (mode !== "EOF" && mode !== "end") {
      runtime().emit(call("late", "late", "unwanted"), result(ids.at(-1)!));
      await runtime().flush();
    }
    if (mode === "failed") save.reject(new Error("save failed"));
    else save.resolve();
    await expect(turn).rejects.toThrow();
    expect(queue.subscribed).toBe(false);
    expect(events).toEqual(mode === "failed" ? [] : [...queue.pending().map(q => q.text), "round:assistant,user"]);
    if (mode === "failed") return;
    expect(interrupts).toBe(mode === "EOF" ? 0 : 1);
    expect(rounds[0].messages[1].content).toMatchObject([{ tool_use_id: "local", content: "Sent.", is_error: false }]);
    if (mode === "EOF") return;
    const next = session.run(createClaudeStreamState(callbacks(), "/work", "p2"), "next", undefined, undefined);
    runtime().emit(text("after", "Next."), result("p2"));
    expect((await next).text).toBe("Next.");
  });

  test("EOF stops host tools while a received answer waits for its input save", async () => {
    const { session, runtime, bind } = open();
    const save = Promise.withResolvers<ApiMessage[]>();
    const queue = new FakeQueue();
    queue.set({ id: "q", text: "report" });
    const state = createClaudeStreamState({ ...callbacks(), onQueuedInput: () => save.promise }, "/work", "p1");
    const turn = session.run(state, "go", async () => [], undefined, [], queue);
    const binding = await bind();
    runtime().emit(lifecycle("p1", "started"));
    // The prompt reader and the output reader run independently.
    await new Promise<void>(resolve => setImmediate(resolve));
    const uuid = String(sentInput(runtime())[0].uuid);
    runtime().emit(lifecycle(uuid, "started"), text("a1", "OK."), answered("p1", uuid));
    await runtime().flush();
    runtime().close();
    await new Promise<void>(resolve => setImmediate(resolve));
    const aborted = binding.signal?.aborted;
    const late = bind().then(() => true, () => false);
    save.resolve([{ role: "user", content: "report" }]);
    expect((await turn).text).toBe("OK.");
    expect(aborted).toBe(true);
    expect(await late).toBe(false);
  });

  test.each(["EOF", "error", "closed"])("an interrupted Claude process keeps completed results and pairs its unfinished tool calls (%s)", async end => {
    const { session, runtime } = open();
    const rounds: ProviderRound[] = [];
    const completed: string[] = [];
    const updates: unknown[] = [];
    const state = createClaudeStreamState({
      ...callbacks(rounds), onToolResult: block => { completed.push(block.toolCallId); },
      onBlocksUpdate: blocks => { updates.push(blocks); },
    }, "/work", "p1");
    const turn = session.run(state, "go", undefined, undefined);
    runtime().emit(init, call("a1", "t1", "first"), call("a2", "t2", "second"), output("u1", "t1", "finished"));
    runtime().emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Working" } } });
    await runtime().flush();
    if (end === "EOF") runtime().close();
    else if (end === "closed") session.close("test");
    else runtime().emit({ ...result("p1"), is_error: true, errors: ["lost process"] });
    await expect(turn).rejects.toThrow(end === "error" ? "lost process" : "exited before finishing");
    expect(completed).toEqual(["t1", "t2"]);
    expect(updates).toEqual([[{ type: "text", text: "Working" }]]);
    expect(rounds).toHaveLength(1);
    expect(rounds[0].messages[0].content).toMatchObject([{ type: "tool_use", id: "t1" }, { type: "tool_use", id: "t2" }]);
    expect(rounds[0].messages[1].content).toMatchObject([
      { tool_use_id: "t1", content: "finished", is_error: false },
      { tool_use_id: "t2", content: "Interrupted before this tool call finished.", is_error: true },
    ]);
    expect(rounds[0].messages[1].providerData).toBeUndefined();
  });

  test.each(["text", "thinking", "child", "same id", "no id", "before replacement"])("EOF after an API retry salvages only the live attempt (%s)", async mode => {
    const { session, runtime } = open();
    let tail = "";
    const state = createClaudeStreamState({
      ...callbacks(),
      onText: chunk => { tail += chunk; },
      onThinking: chunk => { tail += chunk; },
      onBlocksUpdate: blocks => { tail = blocks.map(b => b.type === "text" || b.type === "thinking" ? b.text : "").join(""); },
    }, "/work", "p1");
    const turn = session.run(state, "go", undefined, undefined);
    const start = (id: string) => ({ ...callStart, event: { type: "message_start", message: { id, usage: { input_tokens: 1 } } } });
    const delta = (text: string) => ({ type: "stream_event", event: { type: "content_block_delta", delta: mode === "thinking"
      ? { type: "thinking_delta", thinking: text } : { type: "text_delta", text } } });
    runtime().emit(init, start("first"), text("confirmed", "Keep."), delta("Old."),
      { type: "system", subtype: "api_retry", attempt: 1, error_status: 503, parent_tool_use_id: mode === "child" ? "child" : null });
    const replaced = mode === "text" || mode === "thinking";
    if (replaced) runtime().emit(start("second"), delta("New."));
    if (mode === "child") runtime().emit(start("second"));
    if (mode === "same id") runtime().emit(start("first"));
    if (mode === "no id") runtime().emit(callStart);
    await runtime().flush();
    runtime().close();
    await expect(turn).rejects.toThrow("exited before finishing");
    expect(tail).toBe(replaced ? "Keep.New." : "Keep.Old.");
    expect(state.pendingText + state.pendingThinking).toBe(replaced ? "New." : "Old.");
    expect(state.blocks).toEqual([{ type: "text", text: "Keep." }]);
  });

  test.each(["", "Fi", "Fished.", "Finished."])("EOF keeps the confirmed answer in the live salvage tail after %j", async delta => {
    const { session, runtime } = open();
    const rounds: ProviderRound[] = [];
    let tail = "";
    let syncs = 0;
    const state = createClaudeStreamState({
      ...callbacks(rounds),
      onText: chunk => { tail += chunk; },
      onBlocksUpdate: blocks => {
        syncs++;
        tail = blocks.map(block => block.type === "text" ? block.text : "").join("");
      },
    }, "/work", "p1");
    const turn = session.run(state, "go", undefined, undefined);
    runtime().emit(init, call("a1", "t1", "build"), output("u1", "t1", "ok"));
    if (delta) runtime().emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: delta } } });
    runtime().emit(text("a2", "Finished."));
    await runtime().flush();
    runtime().close();
    await expect(turn).rejects.toThrow("exited before finishing");
    expect(rounds).toHaveLength(1);
    expect(rounds[0].messages.at(-1)?.providerData?.anthropic?.resumeAt).toBe("u1");
    expect(tail).toBe("Finished.");
    expect(syncs).toBe(delta === "Finished." ? 0 : 1);
  });

  test.each(["missing", "partial", "confirmed"])("a successful result recovers a missing assistant payload without reusing the preceding tool checkpoint (%s)", async delivery => {
    const { session, runtime } = open();
    const rounds: ProviderRound[] = [];
    const state = createClaudeStreamState(callbacks(rounds), "/work", "p1");
    const turn = session.run(state, "go", undefined, undefined);
    runtime().emit(init, call("a1", "t1", "build"), output("u1", "t1", "ok"));
    if (delivery === "partial") runtime().emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Fin" } } });
    if (delivery === "confirmed") runtime().emit(text("a2", "Finished."));
    runtime().emit({ ...result("other"), result: "Unrelated." }, { ...result("p1"), uuid: "result-id", result: "Finished." });
    const done = await turn;
    expect(done.text).toBe("Finished.");
    expect(done.blocks).toEqual([{ type: "text", text: "Finished." }]);
    expect(done.transcriptMessages).toMatchObject([{ role: "assistant", content: [{ type: "text", text: "Finished." }] }]);
    const followup: ApiMessage = { role: "user", content: "Next." };
    const saved = JSON.parse(JSON.stringify([...rounds[0].messages, ...done.transcriptMessages!, followup]));
    const plan = planClaudePrompt(saved, "/work");
    expect(plan.resume?.resumeAt).toBe(delivery === "confirmed" ? "a2" : "u1");
    expect(JSON.stringify(buildClaudeUserContent(plan.pending)).match(/Finished\./g) ?? []).toHaveLength(delivery === "confirmed" ? 0 : 1);
    expect(session.planInput(plan.pending)).toMatchObject({ kind: "prompt", messages: [followup] });
  });

  test("a failed turn ends the process and its tasks", async () => {
    const { convId, session, runtime } = open();
    await startBackgroundTask(session, runtime);
    const turn = session.run(createClaudeStreamState(callbacks(), "/work", "p2"), [{ type: "text", text: "again" }], undefined, undefined);
    await tick();
    runtime().emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["boom"], user_message_uuid: "p2", session_id: SESSION });
    await expect(turn).rejects.toThrow("boom");
    expect(session.isClosed).toBe(true);
    expect(getConversationTasks(convId)).toEqual([]);
  });

  test("other settings or a rewound history cannot continue the process", async () => {
    const { session, runtime } = open();
    await startBackgroundTask(session, runtime);
    expect(session.canContinue(claudeSessionKey("claude-sonnet-5-5", "high", "/work"), { sessionId: SESSION, resumeAt: "a2", cwd: "/work" })).toBe(false);
    expect(session.canContinue(KEY, { sessionId: SESSION, resumeAt: "u1", cwd: "/work" })).toBe(false);
    expect(session.canContinue(KEY, null)).toBe(false);
  });
});

describe("moving a running tool call to the background", () => {
  /** A turn whose model has just called `frames`' tools. */
  async function runningTurn(session: ClaudeCodeSession, runtime: () => FakeRuntime, ...frames: unknown[]) {
    const turn = session.run(createClaudeStreamState(callbacks(), "/work", "p1"), [{ type: "text", text: "run it" }], undefined, undefined);
    await tick();
    runtime().emit(init, ...frames);
    await tick();
    return { turn };
  }

  test("the command becomes a task, the turn goes on, and its end is shown with the turn Claude Code starts", async () => {
    const { convId, session, runtime } = open();
    const { turn } = await runningTurn(session, runtime, call("a1", "t1", "sleep 60"), foregroundTask("b1", "t1"));

    expect(session.backgroundForegroundCalls()).toBe(true);
    await tick();
    expect(runtime().moved).toEqual(["t1"]);

    runtime().emit(tasks({ id: "b1", description: "Sleep 60 seconds" }), output("u1", "t1", "Command was manually backgrounded by user with ID: b1."), text("a2", "it runs on"), result("p1"));
    expect((await turn).text).toBe("it runs on");
    expect(getConversationTasks(convId)).toMatchObject([{ id: "b1", kind: "background", title: "Sleep 60 seconds" }]);

    runtime().emit(finished("b1"), tasks(), text("a3", "it finished"));
    await tick();
    expect(wakes.map(wake => wake.text)).toEqual([expect.stringContaining("[notification] Background task completed: b1")]);
  });

  test("the moved command's clock keeps counting from when the call started", async () => {
    const { convId, session, runtime } = open();
    const { turn } = await runningTurn(session, runtime, call("a1", "t1", "sleep 60"));
    const startedBy = Date.now();
    await Bun.sleep(5);

    runtime().emit(foregroundTask("b1", "t1"), tasks({ id: "b1", description: "Sleep 60 seconds" }));
    await tick();
    expect(getConversationTasks(convId)[0]?.startedAt).toBeLessThanOrEqual(startedBy);

    runtime().emit(output("u1", "t1", "moved"), text("a2", "done"), result("p1"));
    await turn;
  });

  test("asked before Claude Code has registered its task, the call moves as soon as it does, once", async () => {
    const { session, runtime } = open();
    const { turn } = await runningTurn(session, runtime, call("a1", "t1", "sleep 60"));

    expect(session.backgroundForegroundCalls()).toBe(true);
    await tick();
    expect(runtime().moved).toEqual([]);

    runtime().emit(foregroundTask("b1", "t1"));
    await tick();
    expect(runtime().moved).toEqual(["t1"]);
    expect(session.backgroundForegroundCalls()).toBe(true);
    await tick();
    expect(runtime().moved).toEqual(["t1"]);

    runtime().emit(output("u1", "t1", "moved"), text("a2", "done"), result("p1"));
    await turn;
  });

  test("a command that finishes first leaves nothing to move", async () => {
    const { session, runtime } = open();
    const { turn } = await runningTurn(session, runtime, call("a1", "t1", "echo hi"));

    expect(session.backgroundForegroundCalls()).toBe(true);
    runtime().emit(output("u1", "t1", "hi"));
    await tick();
    expect(session.backgroundForegroundCalls()).toBe(false);
    expect(runtime().moved).toEqual([]);

    runtime().emit(text("a2", "done"), result("p1"));
    await turn;
  });

  test("every running shell call moves, the turn being held up by each of them", async () => {
    const { session, runtime } = open();
    const { turn } = await runningTurn(session, runtime, call("a1", "t1", "sleep 60"), call("a2", "t2", "sleep 61"), foregroundTask("b1", "t1"));

    expect(session.backgroundForegroundCalls()).toBe(true);
    await tick();
    expect(runtime().moved).toEqual(["t1"]);

    runtime().emit(foregroundTask("b2", "t2"));
    await tick();
    expect(runtime().moved).toEqual(["t1", "t2"]);

    runtime().emit(output("u1", "t1", "moved"), output("u2", "t2", "moved"), text("a3", "done"), result("p1"));
    await turn;
  });

  test("only a main-thread shell call that holds up the turn can move", async () => {
    const { session, runtime } = open();
    expect(session.backgroundForegroundCalls()).toBe(false);

    const { turn } = await runningTurn(
      session, runtime,
      toolCall("a1", "r1", "Read", { file_path: "/work/a" }),
      toolCall("a2", "t1", "Bash", { command: "sleep 60", run_in_background: true }),
      toolCall("a3", "t2", "Bash", { command: "sleep 60" }, "agent-call"),
    );
    expect(session.backgroundForegroundCalls()).toBe(false);

    runtime().emit(output("u1", "r1", "text"), output("u2", "t1", "started"), text("a4", "done"), result("p1"));
    await turn;
  });

  test("a task registered before its main-thread shell call moves once the call is known", async () => {
    const { session, runtime } = open();
    const { turn } = await runningTurn(session, runtime, foregroundTask("b1", "t1"));
    expect(session.backgroundForegroundCalls()).toBe(false);
    runtime().emit(call("a1", "t1", "sleep 60"));
    await tick();
    expect(session.backgroundForegroundCalls()).toBe(true);
    runtime().emit(output("u1", "t1", "moved"), text("a2", "done"), result("p1"));
    await turn;
    expect(runtime().moved).toEqual(["t1"]);
  });

  test("task registration cannot make a subagent's command or the agent itself a foreground shell call", async () => {
    const { session, runtime } = open();
    const { turn } = await runningTurn(
      session, runtime,
      toolCall("a1", "agent", "Agent", { description: "check build" }),
      { ...foregroundTask("agent-task", "agent"), task_type: "local_agent" },
      toolCall("a2", "child", "Bash", { command: "make" }, "agent"),
      { ...foregroundTask("child-task", "child"), parent_task_id: "agent-task" },
      call("a3", "main", "make test"),
      foregroundTask("main-task", "main"),
    );
    expect(session.backgroundForegroundCalls()).toBe(true);
    runtime().emit(output("u1", "main", "moved"), output("u2", "agent", "finished"), text("a4", "done"), result("p1"));
    await turn;
    expect(runtime().moved).toEqual(["main"]);
  });

  test.each(["child", "previous", "task"])("an unrelated result leaves the foreground call movable (%s)", async kind => {
    const { session, runtime } = open();
    const unrelated = kind === "child" ? { ...result(null), parent_tool_use_id: "child" }
      : kind === "previous" ? result("previous") : answering("task");
    const { turn } = await runningTurn(session, runtime, call("a1", "t1", "build"), foregroundTask("b1", "t1"), unrelated);
    const moving = session.backgroundForegroundCalls();
    runtime().emit(output("u1", "t1", "moved"), text("a2", "done"), result("p1"));
    await turn;
    expect(moving).toBe(true);
    expect(runtime().moved).toEqual(["t1"]);
  });

  test("a repeated shell call cannot make a finished command movable again", async () => {
    const { session, runtime } = open();
    const command = call("a1", "t1", "build");
    const { turn } = await runningTurn(session, runtime, command, output("u1", "t1", "done"), command, foregroundTask("b1", "t1"));
    const moving = session.backgroundForegroundCalls();
    runtime().emit(text("a2", "Done."), result("p1"));
    await turn;
    expect(moving).toBe(false);
    expect(runtime().moved).toEqual([]);
  });

  test("a refusal is reported, and the call can be asked for again", async () => {
    const { convId, session, runtime } = open();
    const { turn } = await runningTurn(session, runtime, call("a1", "t1", "sleep 60"), foregroundTask("b1", "t1"));

    runtime().moveFails = true;
    expect(session.backgroundForegroundCalls()).toBe(true);
    await tick();
    expect(failedMoves).toEqual([{ convId, reason: "background tasks are disabled" }]);

    runtime().moveFails = false;
    expect(session.backgroundForegroundCalls()).toBe(true);
    await tick();
    expect(runtime().moved).toEqual(["t1", "t1"]);

    runtime().emit(output("u1", "t1", "moved"), text("a2", "done"), result("p1"));
    await turn;
  });

  test("a call Claude Code found nothing to move for can be asked for again", async () => {
    const { session, runtime } = open();
    const { turn } = await runningTurn(session, runtime, call("a1", "t1", "sleep 60"), foregroundTask("b1", "t1"));

    runtime().moves = false;
    expect(session.backgroundForegroundCalls()).toBe(true);
    await tick();
    runtime().moves = true;
    expect(session.backgroundForegroundCalls()).toBe(true);
    await tick();
    expect(runtime().moved).toEqual(["t1", "t1"]);
    expect(failedMoves).toEqual([]);

    runtime().emit(output("u1", "t1", "moved"), text("a2", "done"), result("p1"));
    await turn;
  });

  test("a turn's end forgets the calls it left open, and a closed process moves nothing", async () => {
    const { session, runtime } = open();
    const { turn } = await runningTurn(session, runtime, call("a1", "t1", "sleep 60"));
    runtime().emit(text("a2", "done"), result("p1"));
    await turn;
    expect(session.backgroundForegroundCalls()).toBe(false);

    const second = open();
    second.session.run(createClaudeStreamState(callbacks(), "/work", "p2"), [{ type: "text", text: "run it" }], undefined, undefined).catch(() => {});
    await tick();
    second.runtime().emit(init, call("a1", "t1", "sleep 60"));
    await tick();
    second.session.close("test");
    expect(second.session.backgroundForegroundCalls()).toBe(false);
  });
});

describe("queued next-turn messages", () => {
  test.each(["Stop", "EOF"])("%s keeps a buffered input receipt protected from edits", async reason => {
    const { session, runtime, convId } = open();
    const controller = new AbortController();
    const save = Promise.withResolvers<void>();
    const stored: string[] = [];
    const state = createClaudeStreamState({
      ...callbacks(),
      async onQueuedInput(inputs) {
        await save.promise;
        stored.push(...inputs.map(input => input.text));
        queueStore.removeDeliveredMessages(inputs.map(input => input.id));
        return inputs.map(input => ({ role: "user", content: input.text }));
      },
    }, "/work", "p1");
    const queue: QueuedInputSource = {
      pending: () => queueStore.getQueuedMessages(convId).map(({ id, text }) => ({ id, text })),
      subscribe: (listener, offers) => queueStore.observeQueuedMessages(listener, convId, offers),
    };
    try {
      await queueStore.pushQueuedMessage(convId, "one", "next-turn");
      const second = await queueStore.pushQueuedMessage(convId, "two", "next-turn");
      const third = await queueStore.pushQueuedMessage(convId, "three", "next-turn");
      const turn = session.run(state, "go", undefined, controller.signal, [], queue);
      runtime().emit(lifecycle("p1", "started"));
      await new Promise<void>(resolve => setImmediate(resolve));
      const sent = sentInput(runtime());
      expect(sent).toHaveLength(3);
      runtime().emit(...sent.map((input, i) => lifecycle(String(input.uuid), i < 2 ? "started" : "queued")));
      await runtime().flush();
      if (reason === "Stop") controller.abort();
      else runtime().close();
      await new Promise<void>(resolve => setImmediate(resolve));
      // Only the first receipt has reached onQueuedInput. Both original
      // prompts will be saved, so accepting an edit here would lose it.
      const edit = (id: string) => queueStore.tryChangeQueuedInput(id, () =>
        queueStore.updateQueuedMessage(id, "edited", "next-turn"));
      const edited = [await edit(second.id), await edit(third.id)];
      save.resolve();
      await expect(turn).rejects.toThrow();
      expect(stored).toEqual(["one", "two"]);
      expect(queueStore.getQueuedMessages(convId)).toMatchObject([{ id: third.id, text: "edited" }]);
      expect(edited).toEqual([false, true]);
      expect(sentInput(runtime())).toHaveLength(3);
    } finally {
      save.resolve();
      queueStore.clearQueuedMessages(convId);
    }
  });

  test("are sent once the turn has started and join it at Claude Code's next tool boundary", async () => {
    const { session, runtime } = open();
    const queue = new FakeQueue();
    queue.set({ id: "q1", text: "use staging" });
    const events: string[] = [];
    const turn = session.run(createClaudeStreamState(takingCallbacks(events), "/work", "p1"), [{ type: "text", text: "deploy" }], undefined, undefined, [], queue);
    await tick();
    // The turn's own prompt is taken first.
    expect(sentInput(runtime())).toEqual([]);

    runtime().emit(lifecycle("p1", "queued"), lifecycle("p1", "started"), init, call("a1", "t1", "make deploy"));
    await tick();
    const [sent] = sentInput(runtime());
    expect(sent.message.content).toEqual([{ type: "text", text: "use staging" }]);

    runtime().emit(output("u1", "t1", "deploying"), lifecycle(String(sent.uuid), "started"), text("a2", "Switched to staging."), answered("p1", String(sent.uuid)));
    expect((await turn).text).toBe("Switched to staging.");
    expect(events).toEqual(["round:assistant,user", "input:use staging"]);
    expect(queue.subscribed).toBe(false);
  });

  test("a result before Claude Code takes one in does not end the turn: it goes on to answer it", async () => {
    const { session, runtime } = open();
    const queue = new FakeQueue();
    const events: string[] = [];
    const rounds: ProviderRound[] = [];
    let ended = false;
    const turn = session.run(createClaudeStreamState(takingCallbacks(events, rounds), "/work", "p1"), [{ type: "text", text: "write it" }], undefined, undefined, [], queue);
    void turn.then(() => { ended = true; });
    await tick();
    runtime().emit(lifecycle("p1", "started"), init);
    await tick();
    queue.set({ id: "q1", text: "and test it" });
    await tick();
    const [sent] = sentInput(runtime());

    runtime().emit(text("a1", "Written."), result("p1"));
    await tick();
    expect(ended).toBe(false);

    runtime().emit(lifecycle("p1", "completed"), lifecycle(String(sent.uuid), "started"), init, text("a2", "Tested."), result(String(sent.uuid)));
    const shown = await turn;
    expect(shown.text).toBe("Tested.");
    expect(events).toEqual(["round:assistant", "input:and test it"]);
    // What came before the input is a round of its own, resumable after it.
    expect(rounds[0].messages[0]).toMatchObject({ role: "assistant", providerData: { anthropic: { sessionId: SESSION, resumeAt: "a1" } } });
  });

  test.each(["success", "error"])("a late %s for the previous prompt cannot end the answer to a started input", async kind => {
    const { session, runtime } = open();
    const queue = new FakeQueue();
    queue.set({ id: "q", text: "test it" });
    const events: string[] = [];
    const turn = session.run(createClaudeStreamState(takingCallbacks(events), "/work", "p1"), "build", undefined, undefined, [], queue);
    runtime().emit(lifecycle("p1", "started"));
    await new Promise<void>(resolve => setImmediate(resolve));
    const uuid = String(sentInput(runtime())[0].uuid);
    runtime().emit(
      text("a1", "Built."), result("p1"), lifecycle(uuid, "started"),
      { ...result("p1"), is_error: kind === "error", errors: ["stale"] },
      init, text("a2", "Tested."), result(uuid),
    );
    expect((await turn).text).toBe("Tested.");
    expect(events).toEqual(["round:assistant", "input:test it"]);
    expect(wakes).toEqual([]);
  });

  test("one Claude Code took in is not sent again while it is being committed, whatever else is queued meanwhile", async () => {
    const { session, runtime } = open();
    const queue = new FakeQueue();
    const events: string[] = [];
    // Committing taken input takes a while (a long transcript), and the entry
    // stays queued until it is committed.
    const commits: Array<() => void> = [];
    const taking: StreamCallbacks = {
      ...takingCallbacks(events),
      onQueuedInput: (inputs) => new Promise((resolve) => {
        events.push(`input:${inputs.map(input => input.text).join(",")}`);
        commits.push(() => {
          queue.set(...queue.entries.filter(entry => !inputs.some(input => input.id === entry.id)));
          resolve(inputs.map(input => ({ role: "user", content: input.text })));
        });
      }),
    };
    const turn = session.run(createClaudeStreamState(taking, "/work", "p1"), [{ type: "text", text: "wait" }], undefined, undefined, [], queue);
    await tick();
    runtime().emit(lifecycle("p1", "started"), init, call("a1", "t1", "sleep 60"));
    await tick();
    queue.set({ id: "q1", text: "no no" }, { id: "q2", text: "I mean the other issue" });
    await tick();
    const [first, second] = sentInput(runtime());

    runtime().emit(output("u1", "t1", "interrupted"), lifecycle(String(first.uuid), "started"));
    await tick();
    expect(commits).toHaveLength(1);
    // Any queue change while q1 is committed: another message, or another conversation's queue.
    queue.set(...queue.entries, { id: "q3", text: "like this" });
    await tick();
    expect(sentInput(runtime()).map(sent => sent.message.content)).toEqual([
      [{ type: "text", text: "no no" }],
      [{ type: "text", text: "I mean the other issue" }],
      [{ type: "text", text: "like this" }],
    ]);
    commits.shift()!();
    await tick();
    expect(sentInput(runtime())).toHaveLength(3);

    runtime().emit(lifecycle(String(second.uuid), "started"));
    await tick();
    queue.set(...queue.entries);
    await tick();
    expect(sentInput(runtime())).toHaveLength(3);
    commits.shift()!();
    await tick();
    const third = sentInput(runtime())[2];
    runtime().emit(lifecycle(String(third.uuid), "started"));
    await tick();
    commits.shift()!();
    await tick();
    runtime().emit(text("a2", "Got it."), answered("p1", String(first.uuid), String(second.uuid), String(third.uuid)));
    expect((await turn).text).toBe("Got it.");
    expect(events).toEqual(["round:assistant,user", "input:no no", "input:I mean the other issue", "input:like this"]);
    expect(sentInput(runtime())).toHaveLength(3);
  });

  test("one edited or unqueued before Claude Code takes it in is withdrawn", async () => {
    const { session, runtime } = open();
    const queue = new FakeQueue();
    const events: string[] = [];
    const turn = session.run(createClaudeStreamState(takingCallbacks(events), "/work", "p1"), [{ type: "text", text: "build" }], undefined, undefined, [], queue);
    await tick();
    runtime().emit(lifecycle("p1", "started"), init, call("a1", "t1", "make"));
    await tick();
    queue.set({ id: "q1", text: "use clang" });
    await tick();
    queue.set({ id: "q1", text: "use gcc" });
    await tick();
    const [first, edited] = sentInput(runtime());
    expect(runtime().withdrawn).toEqual([String(first.uuid)]);
    expect(edited.message.content).toEqual([{ type: "text", text: "use gcc" }]);

    queue.set();
    await tick();
    expect(runtime().withdrawn).toEqual([String(first.uuid), String(edited.uuid)]);
    runtime().emit(lifecycle(String(edited.uuid), "cancelled"), output("u1", "t1", "built"), text("a2", "Built."), result("p1"));
    expect((await turn).text).toBe("Built.");
    expect(events).toEqual(["round:assistant,user"]);
  });

  test("an edited input rejoins the running turn when cancellation arrives before the withdrawal reply", async () => {
    const { session, runtime } = open();
    const queue = new FakeQueue();
    queue.set({ id: "q1", text: "use clang" });
    const events: string[] = [];
    const turn = session.run(createClaudeStreamState(takingCallbacks(events), "/work", "p1"), [{ type: "text", text: "build" }], undefined, undefined, [], queue);
    runtime().emit(lifecycle("p1", "started"), init, call("a1", "t1", "make"));
    for (let i = 0; i < 50 && !sentInput(runtime()).length; i++) await tick();

    const reply = Promise.withResolvers<boolean>();
    runtime().cancelAsyncMessage = uuid => {
      runtime().emit(lifecycle(uuid, "cancelled"), output("u1", "t1", "built"));
      return reply.promise;
    };
    queue.set({ id: "q1", text: "use gcc" });
    // The tool result confirms that the preceding cancellation was processed.
    for (let i = 0; i < 50 && !events.length; i++) await tick();
    expect(events).toEqual(["round:assistant,user"]);
    reply.resolve(true);
    for (let i = 0; i < 50 && sentInput(runtime()).length < 2; i++) await tick();
    const sent = sentInput(runtime());
    const replacements = sent.slice(1).map(input => String(input.uuid));
    runtime().emit(...replacements.map(id => lifecycle(id, "started")), text("a2", "done"), answered("p1", ...replacements));
    await turn;
    expect(sent.map(input => input.message.content)).toEqual([
      [{ type: "text", text: "use clang" }],
      [{ type: "text", text: "use gcc" }],
    ]);
    expect(events).toEqual(["round:assistant,user", "input:use gcc"]);
  });

  test.each(["withdrew", "cancelled first", "taken", "refused", "failed", "timeout", "stop"])(
    "an edit can replace an outstanding offer only after withdrawal (%s)", async mode => {
      const { session, runtime } = open();
      const queue = new FakeQueue();
      queue.set({ id: "q1", text: "original" });
      const events: string[] = [];
      const controller = new AbortController();
      const turn = session.run(createClaudeStreamState(takingCallbacks(events), "/work", "p1"),
        [{ type: "text", text: "build" }], undefined, controller.signal, [], queue);
      runtime().emit(lifecycle("p1", "started"), init, call("a1", "t1", "make"));
      for (let i = 0; i < 50 && !sentInput(runtime()).length; i++) await tick();
      const uuid = String(sentInput(runtime())[0].uuid);
      const reply = Promise.withResolvers<boolean>();
      runtime().cancelAsyncMessage = () => {
        if (mode === "failed") throw new Error("not connected");
        return reply.promise;
      };
      expect(queue.offers?.has("q1")).toBe(true);
      expect(queue.offers?.has("q2")).toBe(false);
      const accepted = mode === "withdrew" || mode === "cancelled first";
      if (mode === "timeout") jest.useFakeTimers({ now: Date.now() });
      try {
        const edit = queue.offers!.withdraw!("q1", () => {
          queue.set({ id: "q1", text: "replacement" });
          return true;
        });
        expect(queue.entries[0].text).toBe("original");
        if (mode === "timeout") jest.advanceTimersByTime(500);
        else if (mode === "stop") {
          controller.abort();
          await expect(turn).rejects.toThrow();
        } else if (mode === "cancelled first" || mode === "taken") {
          runtime().emit(lifecycle(uuid, mode === "taken" ? "started" : "cancelled"));
        } else reply.resolve(accepted);
        expect(await edit).toBe(accepted);
      } finally {
        if (mode === "timeout") jest.useRealTimers();
        reply.resolve(true);
      }
      await tick();
      const expected = accepted ? "replacement" : "original";
      expect(queue.entries[0].text).toBe(expected);
      if (mode === "stop") {
        expect(queue.subscribed).toBe(false);
        return;
      }
      const sent = sentInput(runtime());
      // A late positive cancellation after timeout must reoffer the unedited input.
      expect(sent).toHaveLength(accepted || mode === "timeout" ? 2 : 1);
      const current = String(sent.at(-1)!.uuid);
      runtime().emit(output("u1", "t1", "built"));
      if (mode !== "taken") runtime().emit(lifecycle(current, "started"));
      runtime().emit(text("a2", "done"), answered("p1", current));
      await turn;
      expect(events.filter(event => event.startsWith("input:"))).toEqual([`input:${expected}`]);
    });

  test("one Claude Code took in before it could be withdrawn still joins the turn as it was sent", async () => {
    const { session, runtime } = open();
    const queue = new FakeQueue();
    const events: string[] = [];
    const turn = session.run(createClaudeStreamState(takingCallbacks(events), "/work", "p1"), [{ type: "text", text: "build" }], undefined, undefined, [], queue);
    await tick();
    runtime().emit(lifecycle("p1", "started"), init, call("a1", "t1", "make"));
    await tick();
    queue.set({ id: "q1", text: "use clang" });
    await tick();
    runtime().withdrawable = false;
    queue.set();
    await tick();
    const [sent] = sentInput(runtime());
    runtime().emit(output("u1", "t1", "built"), lifecycle(String(sent.uuid), "started"), text("a2", "Built with clang."), answered("p1", String(sent.uuid)));
    expect((await turn).text).toBe("Built with clang.");
    expect(events).toEqual(["round:assistant,user", "input:use clang"]);
  });

  test("an interrupt withdraws queued messages Claude Code has not taken in", async () => {
    const { session, runtime } = open();
    const queue = new FakeQueue();
    const controller = new AbortController();
    const turn = session.run(createClaudeStreamState(takingCallbacks([]), "/work", "p1"), [{ type: "text", text: "build" }], undefined, controller.signal, [], queue);
    await tick();
    runtime().emit(lifecycle("p1", "started"), init, call("a1", "t1", "make"));
    await tick();
    queue.set({ id: "q1", text: "use gcc" });
    await tick();
    controller.abort();
    await expect(turn).rejects.toThrow();
    expect(runtime().interruptOptions).toEqual([{ cancelQueued: true }]);
    expect(queue.subscribed).toBe(false);
  });

  test("an interrupt while Claude Code answers queued input it ran after the result drops the rest of that turn", async () => {
    const { session, runtime } = open();
    const queue = new FakeQueue();
    const controller = new AbortController();
    const turn = session.run(createClaudeStreamState(takingCallbacks([]), "/work", "p1"), [{ type: "text", text: "write it" }], undefined, controller.signal, [], queue);
    await tick();
    runtime().emit(lifecycle("p1", "started"), init);
    await tick();
    queue.set({ id: "q1", text: "and test it" });
    await tick();
    const [sent] = sentInput(runtime());
    runtime().emit(text("a1", "Written."), result("p1"), lifecycle(String(sent.uuid), "started"), init, text("a2", "Testing"));
    await tick();
    controller.abort();
    await expect(turn).rejects.toThrow();
    expect(runtime().interruptOptions).toEqual([undefined]);

    const next = session.run(createClaudeStreamState(callbacks(), "/work", "p2"), [{ type: "text", text: "go on" }], undefined, undefined);
    await tick();
    runtime().emit({ ...result(String(sent.uuid)), subtype: "error_during_execution", is_error: true }, init, text("a3", "ok"), result("p2"));
    expect((await next).text).toBe("ok");
    expect(session.isClosed).toBe(false);
  });

  test("wait for the turn to end when Claude Code does not report what becomes of what it is sent", async () => {
    const { session, runtime } = open();
    const queue = new FakeQueue();
    queue.set({ id: "q1", text: "use staging" });
    const turn = session.run(createClaudeStreamState(takingCallbacks([]), "/work", "p1"), [{ type: "text", text: "deploy" }], undefined, undefined, [], queue);
    await tick();
    runtime().emit(init, call("a1", "t1", "make deploy"), output("u1", "t1", "deployed"), text("a2", "Deployed."), result("p1"));
    expect((await turn).text).toBe("Deployed.");
    expect(sentInput(runtime())).toEqual([]);
    expect(queue.subscribed).toBe(false);
  });
});

describe("Claude Code processes outliving the daemon", () => {
  test("a daemon restart detaches the turn instead of interrupting it", async () => {
    const relay = new FakeRelay();
    const { convId, session, runtime } = openWithRelay(relay);
    const controller = new AbortController();
    const rounds: ProviderRound[] = [];
    const turn = session.run(createClaudeStreamState(callbacks(rounds), "/work", "p1"), [{ type: "text", text: "build it" }], undefined, controller.signal);
    await tick();
    runtime().emit(init, call("a1", "t1", "make"));
    await tick();
    controller.abort("daemon-restart");
    const error = await turn.catch((caught: unknown) => caught);
    expect(isDetachedTurnError(error)).toBe(true);
    expect(rounds).toEqual([]);
    expect(runtime().interrupts).toBe(0);
    expect(relay.detached).toBe(true);
    expect(session.isClosed).toBe(true);
    expect(getClaudeCodeSession(convId)).toBeUndefined();
  });

  async function detachWithQueue(
    phase: "queued" | "committing" | "sent" = "queued", saved?: ApiMessage, more: QueuedInput[] = [],
    hint?: (uuids: string[]) => string[],
  ) {
    const relay = new FakeRelay();
    const old = openWithRelay(relay);
    const queue = new FakeQueue();
    queue.set({ id: "q1", text: "and test it" }, ...more);
    const events: string[] = [];
    const committing = Promise.withResolvers<ApiMessage[]>();
    const callbacks = takingCallbacks(events);
    if (phase === "committing") callbacks.onQueuedInput = () => committing.promise;
    const turn = old.session.run(createClaudeStreamState(callbacks, "/work", "p1"),
      [{ type: "text", text: "build" }], undefined, undefined, [], queue);
    old.runtime().emit(lifecycle("p1", "started"), init, call("a1", "t1", "make"));
    for (let i = 0; i < 50 && sentInput(old.runtime()).length < 1 + more.length; i++) await tick();
    const uuids = sentInput(old.runtime()).map(input => String(input.uuid));
    const [uuid] = uuids;
    // The tool round's commit trims even the "queued" frame from relay replay.
    if (phase !== "sent") old.runtime().emit(...uuids.map(id => lifecycle(id, "queued")));
    old.runtime().emit(output("u1", "t1", "built"));
    if (phase === "committing") old.runtime().emit(lifecycle(uuid, "started"));
    await old.runtime().flush();
    expect(relay.commits.at(-1)?.through).toBe("u1");
    const reply = Promise.withResolvers<boolean>();
    old.runtime().cancelAsyncMessage = id => {
      old.runtime().withdrawn.push(id);
      return reply.promise;
    };
    old.session.detach("restart");
    // Closing the socket freezes the delivery keys, even if the save now succeeds.
    const delivered = [...relay.deliveredKeys];
    if (saved) queue.set();
    if (phase === "committing") committing.resolve(saved ? [saved] : []);
    else reply.reject(new Error("closed before reply"));
    expect(isDetachedTurnError(await turn.catch(error => error))).toBe(true);
    expect(old.runtime().withdrawn).toEqual(phase === "committing" ? uuids.slice(1) : uuids);
    expect(queue.subscribed).toBe(false);
    const next = openWithRelay(new FakeRelay(adoptedHello({ delivered, unanswered: hint?.(uuids) })));
    return { ...next, queue, uuid, uuids };
  }

  test("a buffered acknowledgment keeps replay open past the prompt result that precedes it", async () => {
    const { session, runtime, queue, uuid } = await detachWithQueue("sent");
    expect(session.hasQueuedReplay).toBe(true);
    runtime().emit(text("a2", "Built."), result("p1"), lifecycle(uuid, "queued"),
      lifecycle(uuid, "started"), init, text("a3", "Tested."), result(uuid));
    await runtime().flush();
    const events: string[] = [];
    const done = await session.run(createClaudeStreamState(takingCallbacks(events), "/work"), null, undefined, undefined, [], queue);
    expect(session.hasQueuedReplay).toBe(false);
    expect(done.text).toBe("Tested.");
    expect(events).toEqual(["round:assistant", "input:and test it"]);
    expect(sentInput(runtime())).toHaveLength(0);
  });

  test.each(["queued", "started", "cancelled"] as const)("a late %s receipt after the adopted prompt result preserves FIFO", async outcome => {
    const { session, runtime, queue, uuid } = await detachWithQueue("sent");
    queue.set(...queue.pending(), { id: "q2", text: "then publish" });
    runtime().emit(text("a2", "Built."), result("p1"));
    await runtime().flush();
    const events: string[] = [];
    const turn = session.run(createClaudeStreamState(takingCallbacks(events), "/work"), null, undefined, undefined, [], queue);
    await runtime().flush();
    expect(sentInput(runtime())).toHaveLength(0);
    if (outcome === "queued") runtime().emit(lifecycle(uuid, "queued"));
    runtime().emit(lifecycle(uuid, outcome === "cancelled" ? "cancelled" : "started"));
    const expected = outcome === "cancelled" ? 2 : 1;
    for (let i = 0; i < 50 && sentInput(runtime()).length < expected; i++) await tick();
    const sent = sentInput(runtime()).map(input => String(input.uuid));
    expect(sent).toHaveLength(expected);
    expect(sent).not.toContain(uuid);
    const taken = outcome === "cancelled" ? sent : [uuid, ...sent];
    runtime().emit(...sent.map(id => lifecycle(id, "started")), init, text("a3", "Published."), answered(...taken));
    expect((await turn).text).toBe("Published.");
    expect(events).toEqual(["round:assistant", "input:and test it", "input:then publish"]);
  });

  test.each(["old relay", "unrelated", "seen"] as const)("the receipt hint only chooses a bounded wait (%s)", async kind => {
    const hint = kind === "old relay" ? undefined : (ids: string[]) => kind === "seen" ? ids : ["other"];
    const { session, runtime, queue } = await detachWithQueue("sent", undefined, [], hint);
    queue.set(...queue.pending(), { id: "q2", text: "then publish" });
    const events: string[] = [];
    const timers = spyOn(globalThis, "setTimeout");
    try {
      const turn = session.run(createClaudeStreamState(takingCallbacks(events), "/work"), null, undefined, undefined, [], queue);
      runtime().emit(text("a2", "Built."), result("p1"), lifecycle("other", "queued"), lifecycle("other", "cancelled"), answering("other"));
      expect((await turn).text).toBe("Built.");
      const waits = timers.mock.calls.map(([, ms]) => ms).filter(ms => ms === 100 || ms === 500);
      expect(waits).toEqual([kind === "seen" ? 500 : 100]);
      expect(events).toEqual([]);
      expect(runtime().withdrawn).toEqual([]);
      expect(sentInput(runtime())).toHaveLength(0);
      expect(queue.pending().map(input => input.id)).toEqual(["q1", "q2"]);
    } finally {
      timers.mockRestore();
    }
  });

  test("a new autonomous turn is separate while an adopted send has no receipt", async () => {
    const { session, runtime, queue } = await detachWithQueue("sent", undefined, [], ids => ids);
    const events: string[] = [];
    const turn = session.run(createClaudeStreamState(takingCallbacks(events), "/work"), null, undefined, undefined, [], queue);
    runtime().emit(text("a2", "Built."), result("p1"), lifecycle("other", "started"), init, text("a3", "and test it"), answering("other"));
    await runtime().flush();
    expect((await turn).text).toBe("Built.");
    expect(events).toEqual([]);
    expect(wakes).toHaveLength(1);
    expect(queue.pending()).toHaveLength(1);
    expect(sentInput(runtime())).toHaveLength(0);
  });

  test("a sent command first acknowledged after adoption still joins its turn", async () => {
    const { session, runtime, queue, uuid } = await detachWithQueue("sent");
    const events: string[] = [];
    const turn = session.run(createClaudeStreamState(takingCallbacks(events), "/work"), null, undefined, undefined, [], queue);
    runtime().emit(lifecycle(uuid, "started"), text("a3", "Done."), answered("p1", uuid));
    await turn;
    expect(events).toEqual(["input:and test it"]);
    expect(sentInput(runtime())).toHaveLength(0);
  });

  test("a queued input saved after detach is already delivered, unlike an edit", async () => {
    const message: ApiMessage = { role: "user", content: "and test it", metadata: { startedAt: 123, queueEntryId: "q1" } as ApiMessage["metadata"] };
    const { session, runtime, uuid, queue } = await detachWithQueue("committing", message);
    runtime().emit(lifecycle(uuid, "started"), text("a3", "Done."), answered("p1", uuid));
    await runtime().flush();
    expect(session.planInput([{ ...message, content: "new text" }]).kind).toBe("prompt");
    expect(session.planInput([message]).kind).toBe("wake");
    const events: string[] = [];
    await session.run(createClaudeStreamState(takingCallbacks(events), "/work"), null, undefined, undefined, [], queue);
    expect(events).toEqual([]);
    expect(runtime().prompts).toHaveLength(0);
  });

  test("removing an adopted command can still withdraw it", async () => {
    const { session, runtime, queue, uuid } = await detachWithQueue();
    const events: string[] = [];
    const turn = session.run(createClaudeStreamState(takingCallbacks(events), "/work"), null, undefined, undefined, [], queue);
    queue.set();
    await runtime().flush();
    runtime().emit(lifecycle(uuid, "cancelled"), text("a3", "Done."), answered("p1"));
    await turn;
    expect(runtime().withdrawn).toEqual([uuid]);
    expect(events).toEqual([]);
  });

  test("a delayed queue lookup matches an already started command", async () => {
    const { session, runtime, queue, uuid } = await detachWithQueue();
    queue.set();
    runtime().emit(lifecycle(uuid, "started"));
    await runtime().flush();
    const events: string[] = [];
    const turn = session.run(createClaudeStreamState(takingCallbacks(events), "/work"), null, undefined, undefined, [], queue);
    queue.set({ id: "q1", text: "and test it" });
    await runtime().flush();
    runtime().emit(text("a3", "Done."), answered("p1", uuid));
    await turn;
    expect(sentInput(runtime())).toHaveLength(0);
    expect(events).toEqual(["input:and test it"]);
  });

  test.each(["queued", "sent"] as const)("an adopted turn commits a %s input started during detach without sending it twice", async phase => {
    const { session, runtime, queue, uuid } = await detachWithQueue(phase);
    // The cancellation lost the race to the tool boundary.
    runtime().emit({ ...lifecycle(uuid, "started"), exocortex_replayed: true },
      { ...call("a2", "t2", "make test"), exocortex_replayed: true });
    await runtime().flush();
    const events: string[] = [];
    const turn = session.run(createClaudeStreamState(takingCallbacks(events), "/work"), null, undefined, undefined, [], queue);
    runtime().emit(output("u2", "t2", "passed"));
    for (let i = 0; i < 50 && !events.includes("round:assistant,user"); i++) await tick();
    expect(sentInput(runtime())).toHaveLength(0);
    expect(events).toEqual(["input:and test it", "round:assistant,user"]);
    runtime().emit(text("a3", "Done."), answered("p1", uuid));
    expect((await turn).text).toBe("Done.");
  });

  test.each(["queued", "sent"] as const)("an adopted turn waits after the original result (detached when %s)", async phase => {
    const { session, runtime, queue, uuid } = await detachWithQueue(phase);
    if (phase === "sent") {
      runtime().emit(lifecycle(uuid, "queued"));
      await runtime().flush();
    }
    const events: string[] = [];
    const turn = session.run(createClaudeStreamState(takingCallbacks(events), "/work"), null, undefined, undefined, [], queue);
    runtime().emit(text("a2", "Built."), result("p1"), lifecycle(uuid, "started"), init, text("a3", "Tested."), result(uuid));
    expect((await turn).text).toBe("Tested.");
    expect(events).toEqual(["round:assistant", "input:and test it"]);
    expect(sentInput(runtime())).toHaveLength(0);
  });

  test("an adopted turn retries committing an already started input before showing its buffered answer", async () => {
    const { session, runtime, queue, uuid } = await detachWithQueue("committing");
    runtime().emit(lifecycle(uuid, "started"), call("a2", "t2", "make test"),
      output("u2", "t2", "passed"), text("a3", "Tested."), answered("p1", uuid));
    await runtime().flush();
    const saved = Promise.withResolvers<ApiMessage[]>();
    const events: string[] = [];
    const state = createClaudeStreamState({
      ...callbacks(),
      onQueuedInput: ([input]) => { events.push(input.text); return saved.promise; },
      onProviderRound: () => events.push("test round"),
    }, "/work");
    const turn = session.run(state, null, undefined, undefined, [], queue);
    const beforeSave = events.slice();
    saved.resolve([{ role: "user", content: "and test it" }]);
    expect((await turn).text).toBe("Tested.");
    expect(beforeSave).toEqual(["and test it"]);
    expect(events).toEqual(["and test it", "test round"]);
    expect(sentInput(runtime())).toHaveLength(0);
  });

  test.each(["answered", "incomplete", "failed save", "cancelled", "untaken"] as const)("EOF before binding the adopted turn (%s)", async outcome => {
    const { session, runtime, queue, uuid } = await detachWithQueue("sent");
    queue.set(...queue.pending(), { id: "q2", text: "then publish" });
    runtime().emit(text("a2", "Built."), result("p1"), lifecycle(uuid, "queued"));
    if (outcome === "cancelled") runtime().emit(lifecycle(uuid, "cancelled"));
    else if (outcome !== "untaken") {
      runtime().emit(lifecycle(uuid, "started"));
      if (outcome !== "incomplete") runtime().emit(init, text("a3", "Tested."), result(uuid));
    }
    await runtime().flush();
    runtime().close();
    await new Promise<void>(resolve => setImmediate(resolve));

    const resume = { sessionId: SESSION, resumeAt: "u1", cwd: "/work" };
    expect(session.canContinue(KEY, resume, [{ role: "user", content: "fresh" }])).toBe(false);
    expect(session.canContinue(KEY, resume)).toBe(true);
    expect(session.planInput([])).toEqual({ kind: "wake" });
    const events: string[] = [];
    const cb = takingCallbacks(events);
    if (outcome === "failed save") cb.onQueuedInput = async () => { throw new Error("save failed"); };
    const turn = session.run(createClaudeStreamState(cb, "/work"), null, undefined, undefined, [], queue);
    const answer = await turn.then(done => done.text, (error: Error) => error.message);
    if (outcome === "cancelled" || outcome === "untaken") {
      expect(answer).toBe("Built.");
      expect(events).toEqual([]);
    } else if (outcome === "failed save") {
      expect(answer).toBe("save failed");
    } else {
      expect(answer).toBe(outcome === "answered" ? "Tested." : "Claude Code exited before finishing the turn.");
      expect(events).toEqual(["round:assistant", "input:and test it"]);
    }
    expect(session.isClosed).toBe(true);
    expect(queue.subscribed).toBe(false);
    expect(runtime().prompts).toHaveLength(0);
  });

  test("a restored start alone before EOF still reports its failed save", async () => {
    const { session, runtime, queue, uuid } = await detachWithQueue("sent");
    runtime().emit(lifecycle(uuid, "started"));
    await runtime().flush();
    runtime().close();
    await new Promise<void>(resolve => setImmediate(resolve));
    const state = createClaudeStreamState({
      ...callbacks(), onQueuedInput: async () => { throw new Error("write failed"); },
    }, "/work");
    await expect(session.run(state, null, undefined, undefined, [], queue)).rejects.toThrow("write failed");
    expect(session.isClosed).toBe(true);
  });

  test("a retained EOF replay cannot grant tool access to the dead runtime", async () => {
    let runtime!: FakeRuntime;
    let bind!: () => Promise<unknown>;
    const session = openClaudeCodeSession(undefined, KEY, (input, binding) => {
      bind = binding;
      runtime = new FakeRuntime(input);
      return runtime as unknown as ClaudeRuntime;
    }, { relay: new FakeRelay(adoptedHello()) as unknown as ClaudeRelay });
    const waiter = bind().then(() => "granted", () => "denied");
    runtime.emit(text("a2", "Built."), result("p1"));
    await runtime.flush();
    runtime.close();
    await new Promise<void>(resolve => setImmediate(resolve));
    const late = bind().then(() => "granted", () => "denied");
    const resultState = createClaudeStreamState(callbacks(), "/work");
    expect((await session.run(resultState, null, async () => [], undefined)).text).toBe("Built.");
    expect(await Promise.all([waiter, late])).toEqual(["denied", "denied"]);
  });

  test("aborting replay during a save never interrupts an exited process", async () => {
    const { session, runtime, queue, uuid } = await detachWithQueue("sent");
    runtime().emit(lifecycle(uuid, "started"), text("a2", "Done."), answered("p1", uuid));
    await runtime().flush();
    runtime().close();
    await new Promise<void>(resolve => setImmediate(resolve));
    const controller = new AbortController();
    const save = Promise.withResolvers<ApiMessage[]>();
    const state = createClaudeStreamState({ ...callbacks(), onQueuedInput: () => save.promise }, "/work");
    const turn = session.run(state, null, undefined, controller.signal, [], queue);
    controller.abort();
    save.resolve([]);
    await expect(turn).rejects.toThrow();
    expect(session.isClosed).toBe(true);
    expect(runtime().interrupts).toBe(0);
  });

  test("EOF with no replayable output closes an adopted session immediately", async () => {
    const { session, runtime } = await detachWithQueue("sent");
    runtime().emit(init);
    await runtime().flush();
    runtime().close();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(session.isClosed).toBe(true);
  });

  test.each(["saved", "save failed", "no result", "start only"] as const)("runtime EOF during an adopted input save (%s)", async outcome => {
    const { session, runtime, queue, uuid } = await detachWithQueue();
    const save = Promise.withResolvers<ApiMessage[]>();
    const state = createClaudeStreamState({ ...callbacks(), onQueuedInput: () => save.promise }, "/work");
    const turn = session.run(state, null, undefined, undefined, [], queue);
    // Handle a rejection even if it arrives before we finish the save.
    const answer = turn.then(done => done.text, (error: Error) => error.message);
    runtime().emit(lifecycle(uuid, "started"));
    if (outcome !== "start only") {
      runtime().emit(text("a2", "Done."));
      if (outcome !== "no result") runtime().emit(answered("p1", uuid));
    }
    await runtime().flush();
    runtime().close();
    await new Promise<void>(resolve => setImmediate(resolve));
    const failed = outcome === "save failed" || outcome === "start only";
    if (failed) save.reject(new Error("not saved"));
    else save.resolve([{ role: "user", content: "and test it" }]);
    const expected = outcome === "saved" ? "Done." : failed ? "not saved" : "Claude Code exited before finishing the turn.";
    expect(await answer).toBe(expected);
    expect(session.isClosed).toBe(true);
  });

  test.each(["new", "cancelled", "unresolved"] as const)("EOF leaves the follow-up queued while saving the answer (%s)", async phase => {
    const next = { id: "q2", text: "then publish" };
    const { session, runtime, queue, uuid, uuids } = await detachWithQueue("queued", undefined, phase === "new" ? [] : [next]);
    const save = Promise.withResolvers<ApiMessage[]>();
    const state = createClaudeStreamState({ ...callbacks(), onQueuedInput: () => save.promise }, "/work");
    const answer = session.run(state, null, undefined, undefined, [], queue).then(done => done.text, () => "failed");
    runtime().emit(lifecycle(uuid, "started"), text("a2", "Done."), answered("p1", uuid));
    if (phase === "cancelled") runtime().emit(lifecycle(uuids[1], "cancelled"));
    await runtime().flush();
    runtime().close();
    await new Promise<void>(resolve => setImmediate(resolve));
    queue.set(next);
    save.resolve([{ role: "user", content: "and test it" }]);
    expect(await answer).toBe("Done.");
    expect(sentInput(runtime())).toHaveLength(0);
    expect(queue.pending()).toEqual([next]);
    expect(session.isClosed).toBe(true);
  });

  test.each(["restored", "retried", "fresh", "started"] as const)("EOF after the save only waits for started follow-ups (%s)", async phase => {
    const next = { id: "q2", text: "then publish" };
    const { session, runtime, queue, uuid, uuids } = await detachWithQueue("queued", undefined, phase === "fresh" ? [] : [next]);
    if (phase === "fresh") queue.set(...queue.pending(), next);
    const events: string[] = [];
    const state = createClaudeStreamState(takingCallbacks(events), "/work");
    const answer = session.run(state, null, undefined, undefined, [], queue).then(done => done.text, () => "failed");
    runtime().emit(lifecycle(uuid, "started"));
    if (phase === "retried") runtime().emit(lifecycle(uuids[1], "cancelled"));
    runtime().emit(text("a2", "Done."), answered("p1", uuid));
    if (phase === "started") runtime().emit(lifecycle(uuids[1], "started"));
    await runtime().flush();
    queue.set(...(phase === "started" ? [] : [next]));
    await new Promise<void>(resolve => setImmediate(resolve));
    runtime().close();
    expect(await answer).toBe(phase === "started" ? "failed" : "Done.");
    expect(events.filter(event => event.startsWith("input:"))).toHaveLength(phase === "started" ? 2 : 1);
    expect(sentInput(runtime())).toHaveLength(phase === "fresh" || phase === "retried" ? 1 : 0);
    expect(session.isClosed).toBe(true);
  });

  test.each(["both", "first", "neither", "stale first"] as const)("EOF waits for both input saves and requires the final answer (answered=%s)", async answeredInputs => {
    const { session, runtime, queue, uuid } = await detachWithQueue();
    queue.set({ id: "q1", text: "and test it" }, { id: "q2", text: "then publish" });
    const first = Promise.withResolvers<ApiMessage[]>();
    const second = Promise.withResolvers<ApiMessage[]>();
    const taken: string[] = [];
    const state = createClaudeStreamState({
      ...callbacks(),
      onQueuedInput: ([input]) => {
        taken.push(input.id);
        return input.id === "q1" ? first.promise : second.promise;
      },
    }, "/work");
    const answer = session.run(state, null, undefined, undefined, [], queue).then(done => done.text, () => "failed");
    runtime().emit(lifecycle(uuid, "started"));
    for (let i = 0; i < 50 && !sentInput(runtime()).length; i++) await tick();
    const next = String(sentInput(runtime())[0].uuid);
    if (answeredInputs !== "neither") runtime().emit(text("a1", "Built."), answered("p1", uuid));
    runtime().emit(lifecycle(next, "started"));
    if (answeredInputs === "both") runtime().emit(init, text("a2", "Done."), result(next));
    if (answeredInputs === "stale first") runtime().emit(answered("p1", uuid));
    await runtime().flush();
    runtime().close();
    await new Promise<void>(resolve => setImmediate(resolve));
    first.resolve([{ role: "user", content: "and test it" }]);
    await new Promise<void>(resolve => setImmediate(resolve));
    second.resolve([{ role: "user", content: "then publish" }]);
    expect(await answer).toBe(answeredInputs === "both" ? "Done." : "failed");
    expect(taken).toEqual(["q1", "q2"]);
    expect(session.isClosed).toBe(true);
  });

  /** The adopted result arrives first. It must stay open for the full
   * receipt grace period, then finish without accepting the queued input. */
  async function finishWithoutReceipt(session: ClaudeCodeSession, runtime: FakeRuntime, queue: FakeQueue) {
    jest.useFakeTimers({ now: Date.now() });
    try {
      let finished = false;
      const turn = session.run(createClaudeStreamState(callbacks(), "/work"), null, undefined, undefined, [], queue)
        .then(result => { finished = true; return result; });
      runtime.emit(text("a2", "Built."), result("p1"));
      await runtime.flush();
      jest.advanceTimersByTime(99);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(finished).toBe(false);
      jest.advanceTimersByTime(1);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(finished).toBe(true);
      expect((await turn).text).toBe("Built.");
    } finally {
      jest.useRealTimers();
    }
  }

  test("an adopted turn stops waiting for a send Claude Code never acknowledged without advancing the queue", async () => {
    const { session, runtime, queue } = await detachWithQueue("sent");
    queue.set(...queue.pending(), { id: "q2", text: "then publish" });
    await finishWithoutReceipt(session, runtime(), queue);
    expect(queue.pending().map(input => input.id)).toEqual(["q1", "q2"]);
    expect(sentInput(runtime())).toHaveLength(0);
  });

  test.each(["alone", "with a follow-up"] as const)("a late buffered result answers only its admitted queue entry (%s)", async mode => {
    const { session, runtime, queue, uuid } = await detachWithQueue("sent");
    await finishWithoutReceipt(session, runtime(), queue);
    // The successor has stored q1 and taken it out of the queue. Before
    // sending, it can see the answer to the old send in a newly queued wake.
    queue.set();
    const first: ApiMessage = { role: "user", content: "and test it", metadata: { queueEntryId: "q1" } as ApiMessage["metadata"] };
    const next: ApiMessage = { ...first, metadata: { queueEntryId: "q2" } as ApiMessage["metadata"] };
    runtime().emit(lifecycle(uuid, "started"), init, text("a3", "Tested."), answered(uuid, "other"));
    await runtime().flush();
    expect(session.planInput([{ ...first, content: "edited" }]).kind).toBe("prompt");
    expect(session.planInput([next]).kind).toBe("prompt");
    const input = session.planInput(mode === "alone" ? [first] : [first, next]);
    expect(input.kind).toBe(mode === "alone" ? "wake" : "prompt");
    if (input.kind === "prompt") expect(input.messages).toEqual([next]);
    const show = session.run(createClaudeStreamState(callbacks(), "/work", input.kind === "prompt" ? "p2" : null),
      input.kind === "prompt" ? input.content : null, undefined, undefined, input.kind === "prompt" ? input.messages : [], queue);
    if (input.kind === "prompt") runtime().emit(init, text("a4", "Again."), result("p2"));
    expect((await show).text).toBe(mode === "alone" ? "Tested." : "Tested.\n\nAgain.");
    expect(cancelled).toEqual([wakes[0].id]);
    expect(runtime().prompts).toHaveLength(mode === "alone" ? 0 : 1);
  });

  test.each(["unrelated", "cancelled", "failed", "subagent"] as const)("a late %s wake cannot acknowledge a queue entry", async kind => {
    const { session, runtime, queue, uuid } = await detachWithQueue("sent");
    await finishWithoutReceipt(session, runtime(), queue);
    queue.set();
    if (kind === "cancelled") runtime().emit(lifecycle(uuid, "cancelled"));
    const answer = kind === "unrelated" ? result("other") : kind === "failed" ? { ...result(uuid), is_error: true }
      : kind === "subagent" ? { ...result(uuid), parent_tool_use_id: "task" } : result(uuid);
    runtime().emit(init, text("a3", "and test it"), answer);
    if (kind === "unrelated") runtime().emit(init, text("a4", "Tested."), result(uuid));
    await runtime().flush();
    const first: ApiMessage = { role: "user", content: "and test it", metadata: { queueEntryId: "q1" } as ApiMessage["metadata"] };
    expect(session.planInput([first]).kind).toBe("prompt");
  });

  test("an adopted queue never resends a third fully answered command", async () => {
    const extra = [{ id: "q2", text: "publish" }, { id: "q3", text: "verify" }];
    const { session, runtime, queue, uuids } = await detachWithQueue("sent", undefined, extra);
    await finishWithoutReceipt(session, runtime(), queue);
    const pending = queue.pending().map((item): ApiMessage => ({
      role: "user", content: item.text, metadata: { queueEntryId: item.id } as ApiMessage["metadata"],
    }));
    queue.set();
    for (const uuid of uuids) runtime().emit(init, text("reply-" + uuid, "Done."), result(uuid));
    runtime().emit(init, text("other", "Other."), result("unrelated"));
    await runtime().flush();
    const input = session.planInput(pending);
    expect(input.kind).toBe("wake");
    if (input.kind !== "wake") throw new Error("Unexpected resend");
    const done = await session.run(createClaudeStreamState(callbacks(), "/work"), null, undefined, undefined, [], queue, input.through);
    expect(done.text).toBe("Done.\n\nDone.\n\nDone.");
    expect(runtime().prompts).toHaveLength(0);
    expect((await session.run(createClaudeStreamState(callbacks(), "/work"), null, undefined, undefined)).text).toBe("Other.");
  });

  test.each(["pair", "fresh", "trailing", "reversed", "gap", "partial", "duplicate", "cancelled", "failed", "subagent",
    "task", "malformed", "bad first", "conflict", "empty", "mixed", "edited"] as const)("separate late answers (%s)", async mode => {
    const { session, runtime, queue, uuids } = await detachWithQueue("sent", undefined, [{ id: "q2", text: "publish" }]);
    await finishWithoutReceipt(session, runtime(), queue);
    queue.set();
    const [u, v] = uuids;
    const first = mode === "reversed" ? v : u;
    const second = mode === "reversed" || mode === "duplicate" ? u : v;
    runtime().emit(init, text("a3", "Tested."), mode === "bad first" ? { ...result(first), user_message_uuids: [first, null] } : result(first));
    if (mode === "gap") runtime().emit(init, text("other", "Elsewhere."), result("other"));
    if (mode === "cancelled") runtime().emit(lifecycle(second, "cancelled"));
    runtime().emit(lifecycle(second, "started"), init, text("a4", "Published."));
    const answer = result(second);
    if (mode !== "partial") runtime().emit(mode === "failed" ? { ...answer, is_error: true }
      : mode === "subagent" ? { ...answer, parent_tool_use_id: "tool" }
      : mode === "task" ? result(second, "task-notification")
      : mode === "malformed" ? { ...answer, user_message_uuids: [second, 42] }
      : mode === "conflict" ? { ...answer, user_message_uuid: "other" }
      : mode === "empty" ? { ...answer, user_message_uuids: [] }
      : mode === "mixed" ? answered(second, "other") : answer);
    if (mode === "trailing") runtime().emit(init, text("later", "Unrelated."), result("foreign"));
    await runtime().flush();
    const entry = (id: string, content: string): ApiMessage => ({ role: "user", content, metadata: { queueEntryId: id } as ApiMessage["metadata"] });
    const a = entry("q1", "and test it"), b = entry("q2", mode === "edited" ? "edit" : "publish"), c = entry("q3", "check");
    if (mode === "bad first") {
      const plan = session.planInput([a, b]);
      expect(plan.kind === "prompt" && plan.messages).toEqual([a, b]);
      return;
    }
    if (mode === "pair") {
      expect(session.planInput([a])).toEqual({ kind: "wake" });
      const swapped = session.planInput([b, a]);
      expect(swapped.kind === "prompt" && swapped.messages).toEqual([b]);
    }
    const input = session.planInput(mode === "fresh" ? [a, b, c] : [a, b]);
    if (mode !== "pair" && mode !== "fresh" && mode !== "trailing") {
      expect(input.kind === "prompt" && input.messages).toEqual([mode === "reversed" ? a : b]);
      return;
    }
    expect(input.kind).toBe(mode === "fresh" ? "prompt" : "wake");
    if (input.kind === "prompt") expect(input.messages).toEqual([c]);
    const state = createClaudeStreamState(callbacks(), "/work", mode === "fresh" ? "p2" : null);
    const show = session.run(state, input.kind === "prompt" ? input.content : null, undefined, undefined,
      input.kind === "prompt" ? input.messages : [], queue, input.kind === "wake" ? input.through : undefined);
    if (mode === "fresh") runtime().emit(init, text("a5", "Checked."), result("p2"));
    expect((await show).text).toBe("Tested.\n\nPublished." + (mode === "fresh" ? "\n\nChecked." : ""));
    expect(runtime().prompts).toHaveLength(mode === "fresh" ? 1 : 0);
    expect(cancelled).toEqual([wakes[0].id]);
    expect(wakes).toHaveLength(mode === "trailing" ? 2 : 1);
    if (mode === "trailing") {
      const later = await session.run(createClaudeStreamState(callbacks(), "/work"), null, undefined, undefined);
      expect(later.text).toBe("Unrelated.");
    }
  });

  test("an adopted turn never credits a new edit to the old command", async () => {
    const { session, runtime, queue, uuid } = await detachWithQueue();
    queue.set({ id: "q1", text: "and benchmark it" });
    runtime().emit(lifecycle(uuid, "cancelled"));
    await runtime().flush();
    const events: string[] = [];
    const turn = session.run(createClaudeStreamState(takingCallbacks(events), "/work"), null, undefined, undefined, [], queue);
    for (let i = 0; i < 50 && !sentInput(runtime()).length; i++) await tick();
    expect(sentInput(runtime()).map(input => input.message.content)).toEqual([[{ type: "text", text: "and benchmark it" }]]);
    const replacement = String(sentInput(runtime())[0].uuid);
    runtime().emit(lifecycle(replacement, "started"), text("a3", "Done."), answered("p1", replacement));
    await turn;
    expect(events).toEqual(["input:and benchmark it"]);
  });

  test.each(["buffered", "live"] as const)("a %s cancellation on adoption retries the old input ahead of a new one", async phase => {
    const { session, runtime, queue, uuid } = await detachWithQueue();
    queue.set({ id: "q1", text: "and test it" }, { id: "q2", text: "then publish" });
    const cancelled = lifecycle(uuid, "cancelled");
    if (phase === "buffered") {
      runtime().emit(cancelled);
      await runtime().flush();
    }
    const events: string[] = [];
    const turn = session.run(createClaudeStreamState(takingCallbacks(events), "/work"), null, undefined, undefined, [], queue);
    if (phase === "live") {
      // An unrelated queue refresh must keep the same order.
      queue.set(...queue.pending());
      await runtime().flush();
      runtime().emit(cancelled);
    }
    for (let i = 0; i < 50 && sentInput(runtime()).length < 2; i++) await tick();
    const sent = sentInput(runtime()).map(message => String(message.uuid));
    runtime().emit(...sent.map(id => lifecycle(id, "started")), text("a2", "Done."), answered("p1", ...sent));
    await turn;
    expect(events).toEqual(["input:and test it", "input:then publish"]);
    expect(sent).toHaveLength(2);
    expect(sent).not.toContain(uuid);
  });

  test("a restored command starting releases a new input behind it without a queue refresh", async () => {
    const { session, runtime, queue, uuid } = await detachWithQueue();
    queue.set({ id: "q1", text: "and test it" }, { id: "q2", text: "then publish" });
    const events: string[] = [];
    const turn = session.run(createClaudeStreamState(takingCallbacks(events), "/work"), null, undefined, undefined, [], queue);
    await runtime().flush();
    const before = sentInput(runtime()).length;
    runtime().emit(lifecycle(uuid, "started"));
    for (let i = 0; i < 50 && !sentInput(runtime()).length; i++) await tick();
    const next = String(sentInput(runtime())[0].uuid);
    runtime().emit(lifecycle(next, "started"), text("a2", "Done."), answered("p1", uuid, next));
    await turn;
    expect(before).toBe(0);
    expect(sentInput(runtime())).toHaveLength(1);
    expect(events).toEqual(["input:and test it", "input:then publish"]);
  });

  test("an adopted turn resends a cancelled input exactly once after detach", async () => {
    const { session, runtime, queue, uuid } = await detachWithQueue();
    runtime().emit({ ...lifecycle(uuid, "cancelled"), exocortex_replayed: true },
      { ...call("a2", "t2", "make test"), exocortex_replayed: true });
    await runtime().flush();
    const events: string[] = [];
    const turn = session.run(createClaudeStreamState(takingCallbacks(events), "/work"), null, undefined, undefined, [], queue);
    for (let i = 0; i < 50 && !sentInput(runtime()).length; i++) await tick();
    expect(sentInput(runtime())).toHaveLength(1);
    const replacement = String(sentInput(runtime())[0].uuid);
    expect(replacement).not.toBe(uuid);
    runtime().emit(output("u2", "t2", "done"), lifecycle(replacement, "started"), text("a3", "Done."), answered("p1", replacement));
    expect((await turn).text).toBe("Done.");
    expect(events).toEqual(["round:assistant,user", "input:and test it"]);
  });

  test("reports each saved round and turn to the relay, with the messages it was sent", async () => {
    const relay = new FakeRelay();
    const { session, runtime } = openWithRelay(relay);
    const prompt: ApiMessage = { role: "user", content: "build it", metadata: { startedAt: 1 } as ApiMessage["metadata"] };
    const turn = session.run(createClaudeStreamState(callbacks(), "/work", "p1"), [{ type: "text", text: "build it" }], undefined, undefined, [prompt]);
    await tick();
    expect(relay.deliveredKeys).toEqual([deliveryKey(prompt)]);
    runtime().emit(init, call("a1", "t1", "make"), output("u1", "t1", "built"), text("a2", "done"), { ...result("p1"), uuid: "r1" });
    await turn;
    expect(relay.commits).toEqual([
      { through: "u1", resume: { sessionId: SESSION, resumeAt: "u1" } },
      { through: "r1", resume: { sessionId: SESSION, resumeAt: "a2" } },
    ]);
  });

  test("a new session continues while history still starts as it was started with", async () => {
    const first: ApiMessage = { role: "user", content: "build it", metadata: { startedAt: 1 } as ApiMessage["metadata"] };
    const convId = `claude-session-test-${Date.now()}-${convCounter++}`;
    const session = openClaudeCodeSession(convId, KEY, (input) => new FakeRuntime(input) as unknown as ClaudeRuntime, { history: historyMark([first]) });
    const followUp: ApiMessage = { role: "user", content: "and test it" };
    expect(session.canContinue(KEY, null, [first, followUp])).toBe(true);
    expect(session.canContinue(KEY, null, [{ ...first, content: "edited" }, followUp])).toBe(false);
    expect(session.canContinue(KEY, { sessionId: SESSION, resumeAt: "a1", cwd: "/work" }, [followUp])).toBe(false);
  });

  test("a process forked at a resume point continues from it before its first commit", async () => {
    const { session } = openWithRelay(new FakeRelay(), { sessionId: "forked-from", resumeAt: "r0" });
    expect(session.canContinue(KEY, { sessionId: "forked-from", resumeAt: "r0", cwd: "/work" })).toBe(true);
    expect(session.canContinue(KEY, { sessionId: "forked-from", resumeAt: "older", cwd: "/work" })).toBe(false);
  });

  test("an adopted process's running turn is held for the replay, which shows it without resending its prompt", async () => {
    const sentBefore: ApiMessage = { role: "user", content: "build it", metadata: { startedAt: 1 } as ApiMessage["metadata"] };
    const relay = new FakeRelay(adoptedHello({ delivered: [deliveryKey(sentBefore), "wake:old-wake"] }));
    const { session, runtime } = openWithRelay(relay);
    expect(session.canContinue(KEY, { sessionId: SESSION, resumeAt: "u1", cwd: "/work" })).toBe(true);

    // Replayed and live output of the turn the previous daemon was showing.
    runtime().emit({ ...call("a2", "t2", "make test"), exocortex_replayed: true }, output("u2", "t2", "passed"));
    await tick();
    expect(wakes).toHaveLength(0);

    expect(session.planInput([sentBefore])).toEqual({ kind: "wake" });
    const rounds: ProviderRound[] = [];
    const shown = session.run(createClaudeStreamState(callbacks(rounds), "/work", null), null, undefined, undefined);
    await tick();
    expect(cancelled).toEqual(["old-wake"]);
    runtime().emit(text("a3", "All green."), result("p-old"));
    expect((await shown).text).toBe("All green.");
    expect(rounds[0].messages.at(-1)).toMatchObject({ role: "user", content: [{ tool_use_id: "t2" }] });
    expect(runtime().prompts).toHaveLength(0);
  });

  test("interrupting an adopted process without background tasks closes it, so the next turn starts a fresh one", async () => {
    const relay = new FakeRelay(adoptedHello({ pending: false }));
    const { session, runtime } = openWithRelay(relay);
    const controller = new AbortController();
    const turn = session.run(createClaudeStreamState(callbacks(), "/work", "p1"), [{ type: "text", text: "go" }], undefined, controller.signal);
    await tick();
    runtime().emit(init, text("a1", "Working"));
    await tick();
    controller.abort();
    await expect(turn).rejects.toThrow();
    expect(relay.commits.at(-1)).toEqual({ through: "a1", resume: null, interrupted: { promptUuid: "p1" } });
    expect(session.isClosed).toBe(false);
    runtime().emit({ ...result("p1"), subtype: "error_during_execution", is_error: true });
    await tick();
    expect(session.isClosed).toBe(true);
  });
});

describe("a running process after `/model` away and back", () => {
  const gpt = { startedAt: 1, endedAt: 2, model: "gpt-6-sol", tokens: 0 } as never;
  const claude = { startedAt: 1, endedAt: 2, model: "claude-opus-5-5", tokens: 0 } as never;

  test("gets the other model's turns as a transcript ahead of the new message", () => {
    const { session } = open();
    const pending: ApiMessage[] = [
      { role: "user", content: "read the note" },
      { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "bash", input: { command: "cat note" } }], metadata: gpt },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "NOTE-42" }] },
      { role: "assistant", content: [{ type: "text", text: "It says NOTE-42." }], metadata: gpt },
      { role: "user", content: "what did it say?" },
    ];
    const input = session.planInput(pending);
    expect(input.kind).toBe("prompt");
    if (input.kind !== "prompt") return;
    expect(input.messages).toEqual([pending[4]]);
    const text = (input.content as Array<{ type: string; text?: string }>).flatMap(block => block.type === "text" ? [block.text ?? ""] : []).join("");
    expect(text).toStartWith("<conversation_history>");
    expect(text).toContain("[tool result call_1]\nNOTE-42");
    expect(text).toEndWith("what did it say?");
  });

  test("its own interrupted turn is not sent again", () => {
    const { session } = open();
    const pending: ApiMessage[] = [
      { role: "assistant", content: [{ type: "text", text: "partial" }], metadata: claude },
      { role: "user", content: "go on" },
    ];
    const input = session.planInput(pending);
    expect(input.kind === "prompt" && input.content).toEqual([{ type: "text", text: "go on" }]);
  });
});
