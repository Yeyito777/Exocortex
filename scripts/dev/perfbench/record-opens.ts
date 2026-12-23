// Runs inside the sandbox made by ./run (BENCH_INSIDE=record-opens.ts): saves what the daemon answers
// to an open of each benchmarked chat, for ../bench-tui-open.ts. Real chats: the file stays in ~/.cache.
import net from "node:net";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
const repo = process.env.BENCH_REPO!, config = process.env.EXOCORTEX_CONFIG_DIR!;
const { socketPath } = await import(join(repo, "shared/src/paths.ts"));
const db = new Database(process.env.BENCH_DB!, { readonly: true });
const has = "deleted_at IS NULL AND EXISTS (SELECT 1 FROM display_entries d WHERE d.conversation_id=conversations.id)";
const ids = (sql: string) => (db.query(sql).all() as Array<{ id: string }>).map(r => r.id);
const huge = ids(`SELECT id FROM conversations WHERE ${has} ORDER BY content_bytes DESC LIMIT 5`);
const typical = ids(`SELECT id FROM conversations WHERE ${has} AND message_count BETWEEN 20 AND 4000 ORDER BY updated_at DESC LIMIT 60`).filter(id => !huge.includes(id)).slice(0, 24);
db.close();
const daemon = Bun.spawn(["bun", "run", join(repo, "daemon/src/main.ts"), "--instance", "bench"], { cwd: join(repo, "daemon"), stdout: "ignore", stderr: Bun.file(join(config, "daemon.err")) });
let socket: net.Socket | null = null;
while (!socket) {
  if (daemon.exitCode !== null) throw new Error("daemon exited");
  socket = existsSync(socketPath()) ? await new Promise<net.Socket | null>(resolve => { const s = net.connect(socketPath(), () => resolve(s)); s.once("error", () => resolve(null)); }) : null;
  if (!socket) await Bun.sleep(20);
}
const saved: string[] = [];
let got = (_: any) => {};
let rest = "";
socket.setEncoding("utf8").on("data", (chunk: string) => {
  const lines = (rest + chunk).split("\n"); rest = lines.pop()!;
  for (const line of lines) {
    if (!line) continue;
    const event = JSON.parse(line);
    if (["conversations_list", "tools_available", "conversation_loaded", "conversation_history_loaded"].includes(event.type)) saved.push(line);
    got(event);
  }
});
const wait = (match: (e: any) => boolean) => new Promise<any>((resolve, reject) => { const t = setTimeout(() => reject(new Error("no answer")), 30_000); got = e => { if (match(e)) { clearTimeout(t); resolve(e); } }; });
const send = (command: object) => socket!.write(`${JSON.stringify(command)}\n`);
const { CAPABILITIES } = { CAPABILITIES: ["history-block-pagination", "history-folded-elision", "history-chat-ranges", "history-revisions", "update-status-push"] };
send({ type: "client_capabilities", capabilities: CAPABILITIES });
let answer = wait(e => e.type === "conversations_list");
send({ type: "ping" }); send({ type: "list_conversations", reqId: "list" });
await answer;
for (const folded of [true, false]) for (const chat of [true, false]) for (const convId of [...typical, ...huge]) {
  const reqId = `${folded ? "folded" : "open"}-${chat ? "chat" : "all"}`;
  answer = wait(e => e.reqId === reqId && (e.type === "conversation_loaded" || e.type === "error"));
  send({ type: "load_conversation", convId, turns: 15, viewport: { rows: 45, cols: 211, folded, chat, imageCell: { width: 8, height: 20 } }, reqId });
  await answer; send({ type: "unsubscribe", convId });
}
writeFileSync(process.env.BENCH_OUT!.replace(/json$/, "events.jsonl"), saved.join("\n") + "\n", { mode: 0o600 });
console.log(`${saved.length} events`);
daemon.kill("SIGTERM"); await daemon.exited; process.exit(0);
