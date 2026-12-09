/**
 * The demo's few daemon commands, over the private daemon's socket:
 *
 *   bun ipc.ts SOCK set-model CONV            the conversation onto the fake model (DeepSeek V4 Pro)
 *   bun ipc.ts SOCK owner CONV TEXT           a prompt as if he typed it (an owner turn)
 *   bun ipc.ts SOCK quiet CONV TEXT           an exo delegation (a quiet turn)
 */
import { connect } from "net";

const [sock, action, convId, text = ""] = process.argv.slice(2);
if (!sock || !action || !convId) { console.error("usage: ipc.ts SOCK set-model|owner|quiet CONV [TEXT]"); process.exit(2); }
const reqId = `demo-${Date.now()}`;
const command = action === "set-model"
  ? { type: "set_model", reqId, convId, provider: "deepseek", model: "deepseek-v4-pro" }
  : { type: "send_message", reqId, convId, text, startedAt: Date.now(), acceptAck: true, ...(action === "quiet" ? { delegation: true } : {}) };

const socket = connect(sock);
let buffer = "";
const timer = setTimeout(() => { console.error(`no answer to ${action} in 15 s`); process.exit(1); }, 15_000);
socket.on("connect", () => socket.write(`${JSON.stringify(command)}\n`));
socket.on("data", data => {
  buffer += data.toString();
  let newline: number;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
    let event: any; try { event = JSON.parse(line); } catch { continue; }
    if (event.reqId !== reqId) continue;
    if (event.type === "error") { console.error(`${action}: ${event.message ?? line}`); process.exit(1); }
    clearTimeout(timer);
    console.log(`${action}: ${event.type}`);
    socket.end();
    process.exit(0);
  }
});
socket.on("error", error => { console.error(String(error)); process.exit(1); });
