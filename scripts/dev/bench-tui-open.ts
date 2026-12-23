// Time the TUI's own work for opening chats: answer parsed, applied and drawn. Prints timings only.
//
//   BENCH_INSIDE=record-opens.ts scripts/dev/perfbench/run REPO LABEL      records the daemon's answers
//   EXOCORTEX_CONFIG_DIR=$(mktemp -d) bun scripts/dev/bench-tui-open.ts ~/.cache/exo-perf/results/LABEL.events.jsonl [--passes 4]
// A .sqlite3 copy instead of a recording works too.
//
// "first" is a chat this process never showed, "again" one reopened after all the others.
import { readFileSync } from "node:fs";
import { createInitialState } from "../../tui/src/state";
import { render } from "../../tui/src/render";
import { handleEvent } from "../../tui/src/events";
import { prepareConversationOpen } from "../../tui/src/conversationscroll/position";

const args = process.argv.slice(2);
const flag = (name: string, fallback: number) => args.includes(name) ? Number(args[args.indexOf(name) + 1]) : fallback;
/** Without a recording: the newest page of each chat in a database copy, whole (the daemon leaves folded work out). */
async function pagesOf(path: string): Promise<string[]> {
  const { SqliteConversationStore } = await import("../../daemon/src/sqlite-conversation-store");
  const { Database } = await import("bun:sqlite");
  const ids = (new Database(path, { readonly: true }).query("SELECT DISTINCT conversation_id id FROM display_entries").all() as Array<{ id: string }>).map(row => row.id);
  const store = new SqliteConversationStore({ path, readonly: true });
  return ids.flatMap(convId => {
    const page = store.loadDisplayPage(convId, 15);
    if (!page) return [];
    const event = { type: "conversation_loaded", convId, provider: "anthropic", model: "claude-opus-5-6", effort: "high", fastMode: false, contextTokens: null, toolOutputsIncluded: false, entries: page.entries };
    return ["folded-chat", "folded-all", "open-all"].map(reqId => JSON.stringify({ ...event, reqId }));
  });
}
const lines = args[0]!.endsWith(".sqlite3") ? await pagesOf(args[0]!) : readFileSync(args[0]!, "utf8").trim().split("\n");
const events = lines.map(line => JSON.parse(line) as any);
const out = process.stdout.write.bind(process.stdout);
let bytes = 0;
process.stdout.write = ((chunk: string | Uint8Array) => { bytes += chunk.length; return true; }) as typeof process.stdout.write;
const daemon = new Proxy({}, { get: () => () => undefined }) as never;
const views: Record<string, { from: string; allMessages: boolean; work: boolean }> = {
  chat: { from: "folded-chat", allMessages: false, work: false },
  "all messages (Ctrl+O)": { from: "folded-all", allMessages: true, work: false },
  "work shown (Ctrl+I)": { from: "open-all", allMessages: true, work: true },
};
const verbose = args.includes("--each");
const only = args.includes("--view") ? args[args.indexOf("--view") + 1] : null;
for (const [view, { from, allMessages, work }] of Object.entries(views)) {
  if (only && !view.startsWith(only)) continue;
  const opens = lines.filter((_, i) => events[i].type === "conversation_loaded" && events[i].reqId === from);
  const state = createInitialState();
  state.cols = flag("--cols", 211); state.rows = flag("--rows", 45);
  state.sidebar.open = true;
  for (const event of events) if (event.type === "conversations_list" || event.type === "tools_available") handleEvent(event, state, daemon);
  state.showAllMessages = allMessages; state.showTurnWork = work;
  for (let pass = 0; pass < flag("--passes", 3); pass++) {
    const parse: number[] = [], apply: number[] = [], draw: number[] = [], cpu = process.cpuUsage();
    for (const line of opens) {
      let t = performance.now();
      const event = JSON.parse(line); delete event.reqId;
      parse.push(performance.now() - t);
      t = performance.now();
      prepareConversationOpen(state, event.convId);
      handleEvent(event, state, daemon);
      apply.push(performance.now() - t);
      t = performance.now();
      render(state);
      draw.push(performance.now() - t);
      if (verbose) out(`  ${event.convId} blocks=${event.entries.reduce((n: number, e: any) => n + (e.blocks?.length ?? 0), 0)} rows=${state.layout.totalLines} draw ${draw.at(-1)!.toFixed(1)}\n`);
      if (state.convId !== event.convId) throw new Error("not opened");
    }
    const stat = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return `${s[s.length >> 1]!.toFixed(1)} / ${s[Math.floor(s.length * .9)]!.toFixed(1)} / ${s.at(-1)!.toFixed(1)}`; };
    const used = process.cpuUsage(cpu);
    out(`${view.padEnd(24)} ${(pass ? `again ${pass}` : "first").padEnd(8)} parse ${stat(parse).padEnd(20)} apply ${stat(apply).padEnd(20)} draw ${stat(draw).padEnd(22)} CPU ${((used.user + used.system) / 1000 / draw.length).toFixed(1)} each   (p50 / p90 / max ms, n=${draw.length})\n`);
  }
}
