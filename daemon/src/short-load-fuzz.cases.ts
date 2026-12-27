/** The same random steps on a chat that is always loaded whole and on one loaded from a recent prompt on where it can be: the model is asked the same, and the same is stored. */
import { expect, test } from "bun:test";
import { updateExocortexConfig } from "@exocortex/shared/config";
import { conversationWorkspaceDir } from "@exocortex/shared/paths";
import * as convStore from "./conversations";
import { isRecentPart } from "./conversation-window";
import { SHORT_LOAD_MIN_ROWS } from "./load-start";
import { isRealUserMessage, type ApiMessage, type StoredMessage } from "./messages";
import { orchestrateCompactConversation, orchestrateSendMessage } from "./orchestrator";
import * as persistence from "./persistence";
import { planClaudePrompt } from "./providers/anthropic/prompt";

const MODEL = "claude-opus-5-6", STEPS = Number(process.env.STEPS ?? 11);
const server = {
  sendTo() {}, broadcast() {}, sendToSubscribers() {}, sendToSubscribersExcept() {},
  hasSubscribers: () => false, hasLegacyHistorySubscribers: () => false, sendHistoryUpdatedToSubscribers() {},
} as never;
const data = (id: string, uuid: string) => ({ anthropic: { sessionId: "s", uuid, resumeAt: uuid, cwd: conversationWorkspaceDir(id) } }) as never;
const answers = (id: string, count: number, name: string): StoredMessage[] => Array.from({ length: count }, (_, i) => ({
  role: "assistant", content: `${name}.${i}`, metadata: { startedAt: 1, endedAt: 1, model: MODEL, tokens: 1 }, providerData: data(id, `${name}.${i}`),
}));
const plain = (id: string, value: unknown) => (JSON.stringify(value) ?? "undefined").replaceAll(id, "ID").replace(/workspaces\/[^"\\]*/g, "workspaces/ID").replace(/\[msg:[^\]]+\]/g, "[msg]")
  .replace(/"(messageId|startedAt|endedAt|workTimerStartedAt|queuedAt|createdAt|updatedAt|compactedAt|setAt|at)":("[^"]*"|[\d.]+)/g, '"$1":0')
  .replace(/"transcriptPrefixHash":"[^"]*"/g, '"transcriptPrefixHash":""').replace(/"generationThroughput":\{[^}]*\}/g, '"generationThroughput":0')
  .replace(/"windowId":"[^"]*"/g, '"windowId":"w"').replace(/,?"loadStart":\{[^}]*\}/g, "");

type Step = { kind: string; a: number; b: number };
function steps(seed: number): Step[] {
  let state = seed * 2654435761 >>> 0;
  const next = () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 2 ** 32; };
  const kinds = ["turn", "turn", "turn", "turn", "turn", "turn", "grow", "grow", "grow", "goal", "clear", "near", "far", "openai", "claude", "claude", "claude", "compact", "overflow", "overflow", "near", "far", "instructions", "clone", "trim"];
  return Array.from({ length: STEPS }, () => ({ kind: kinds[Math.floor(next() * kinds.length)]!, a: next(), b: next() }));
}

async function run(label: string, list: Step[], whole: boolean) {
  updateExocortexConfig(config => { config.diagnostics = { ...config.diagnostics, wholeChatLoads: whole }; });
  let id = `fuzz-${label}`, clock = 1_000_000;
  const short: number[] = [];
  convStore.create(id, "anthropic", MODEL as never, "fuzz");
  const evict = async () => { await convStore.allStored(); convStore.conversationCacheInternalsForTest.evictClean(); };
  const grow = (name: string, prompts: number) => {
    let history = persistence.load(id)!.messages.filter(m => m.role === "user" || m.role === "assistant").length;
    const rows: StoredMessage[] = [];
    const active = convStore.get(id)!.activeContext;
    for (let n = 0; n < prompts; n++, history += 10) rows.push({
      role: "user", content: `prompt ${name} ${n}`, metadata: { startedAt: clock++, endedAt: null, model: MODEL, tokens: 0 } as never,
      contextCheckpoint: { version: 1, provider: "anthropic", model: MODEL as never, windowId: active?.windowId ?? null, transcriptHistoryCount: history, transcriptPrefixHash: "0".repeat(24), contextTokens: 100 + n },
    }, ...answers(id, 9, `answer ${name} ${n}`));
    convStore.appendMessages(id, rows);
  };
  // Ten rows per prompt, starting 10% past the short-load threshold.
  grow("start", Math.round(SHORT_LOAD_MIN_ROWS * 11 / 100));
  const seen: string[] = [];
  for (const [index, { kind, a, b }] of list.entries()) {
    if (b < 0.8) await evict();
    const conv = (await convStore.getAsync(id))!;
    if (isRecentPart(conv.messages)) short.push(index);
    let note = "";
    const asked: string[] = [];
    const ask = async (overflow: boolean) => {
      let calls = 0;
      const outcome = await orchestrateSendMessage(server, null, undefined, id, `step ${index}`, clock++, { onHeaders() {}, onComplete() {}, streamMessageFn: (async (provider: string, messages: ApiMessage[]) => {
        calls++;
        const plan = provider === "anthropic" ? planClaudePrompt(messages, conversationWorkspaceDir(id)) : null;
        // What a resumed session is told; any other provider or new session gets all of it.
        asked.push(plan?.resume && calls === 1 ? plain(id, plan) : plain(id, messages));
        if (overflow && calls === 1) throw Object.assign(new Error("prompt is too long: context window exceeded"), { name: "ContextWindowProviderError" });
        const text = overflow && calls === 2 ? `summary ${index}` : `reply ${index}`;
        return { text, thinking: "", stopReason: "stop", blocks: [{ type: "text", text }], toolCalls: [], inputTokens: 500, outputTokens: 5, ...(provider === "anthropic" ? { assistantProviderData: data(id, `turn-${index}`) } : {}) };
      }) as never });
      note = `${outcome.ok} ${outcome.error ?? ""}`;
    };
    switch (kind) {
      case "turn": await ask(false); break;
      case "overflow": await ask(true); break;
      case "grow": if (conv.provider === "anthropic") grow(`g${index}`, 1 + Math.floor(a * 60)); break;
      case "goal": convStore.setGoal(id, `goal ${Math.floor(a * 3)}`); convStore.updateGoalStatus(id, "paused"); break;
      case "clear": convStore.clearGoal(id); break;
      case "openai": convStore.setModel(id, "openai", "gpt-6.1-sol" as never, "high", false); break;
      case "claude": convStore.setModel(id, "anthropic", MODEL as never, "high", false); break;
      case "instructions": await convStore.getFullAsync(id, "test"); convStore.setSystemInstructions(id, a < 0.3 ? "" : `be ${Math.floor(a * 9)}`); break;
      case "trim": await convStore.getFullAsync(id, "test"); note = JSON.stringify(convStore.trimConversation(id, a < 0.5 ? "messages" : "toolresults", 1 + Math.floor(b * 3))?.changed ?? null); break;
      case "clone": id = (await convStore.clone(id))!.id; break;
      case "compact": {
        const outcome = await orchestrateCompactConversation(server, null, undefined, id, clock++, { onHeaders() {}, onComplete() {}, streamMessageFn: (async (_p: unknown, messages: ApiMessage[]) => {
          asked.push(plain(id, messages)); const text = `summary ${index}`;
          return { text, thinking: "", stopReason: "stop", blocks: [{ type: "text", text }], toolCalls: [], inputTokens: 500, outputTokens: 5 };
        }) as never });
        note = `${outcome.ok} ${outcome.error ?? ""}`;
        break;
      }
      default: {
        const users = persistence.load(id)!.messages.filter(isRealUserMessage);
        const target = kind === "near" ? users.length - 1 - Math.floor(a * 4) : Math.floor(users.length * (0.6 + a * 0.4));
        if (users[target]) {
          const result = await convStore.unwindTo(id, target, undefined, users[target]!.metadata!.startedAt!).catch((error: Error) => error);
          note = result instanceof Error ? `threw ${result.message}` : `${result?.status} ${result?.contextTokens} ${result?.historyTotalEntries}`;
        }
      }
    }
    await convStore.allStored();
    const stored = persistence.load(id)!;
    seen.push(JSON.stringify({ index, kind, note: note.replaceAll(id, "ID"), asked, rows: stored.messages.length, summary: convStore.getSummary(id)!.messageCount, tokens: stored.lastContextTokens, checkpoint: !!stored.activeContext, last: plain(id, stored.messages.slice(-4)) }));
  }
  const rows = persistence.load(id)!.messages.map(message => plain(id, message));
  return { seen, rows, short };
}

// These two go through a compaction, a lost session, both providers, a copy and unwinds; SEED=n tries another.
for (const seed of process.env.SEED ? [Number(process.env.SEED)] : [15, 20]) test(`steps of seed ${seed}`, async () => {
  const list = steps(seed);
  const whole = await run(`whole-${seed}`, list, true), mixed = await run(`mixed-${seed}`, list, false);
  console.log(`seed ${seed}: ${list.map(step => step.kind).join(" ")} (${mixed.short.length} short)`);
  expect(whole.short).toEqual([]);
  // These are the steps reached with a partial transcript at production sizes.
  // Comparing two whole loads would miss the behavior under test.
  if (STEPS === 11 && seed === 15) expect(mixed.short).toEqual([0, 1, 2, 3, 4]);
  if (STEPS === 11 && seed === 20) expect(mixed.short).toEqual([0, 1, 2, 3]);
  for (const [index, step] of whole.seen.entries()) if (mixed.seen[index] !== step) {
    const w = JSON.parse(step), m = JSON.parse(mixed.seen[index]!);
    for (const key of Object.keys(w)) if (JSON.stringify(w[key]) !== JSON.stringify(m[key])) {
      const x = JSON.stringify(w[key]), y = JSON.stringify(m[key]); let at = 0; while (x[at] === y[at]) at++;
      console.log(`DIFF seed ${seed} step ${index} ${w.kind} ${key} at ${at}\n  whole ${x.slice(Math.max(0, at - 80), at + 200)}\n  mixed ${y.slice(Math.max(0, at - 80), at + 200)}`);
    }
    throw new Error(`seed ${seed} differs at step ${index} (${w.kind})`);
  }
  expect(mixed.rows).toEqual(whole.rows);
}, 100_000);
