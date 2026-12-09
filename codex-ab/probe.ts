// Minimal Codex app-server JSON-RPC probe (stdio, JSONL).
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
const C = process.env.HOME + "/.local/share/codex-cli/node_modules/.bin/codex";
const key = JSON.parse(readFileSync(process.env.HOME + "/Workspace/exocortex/config/secrets/credentials.json", "utf8")).providers["openai-api-key"].apiKey;
const model = process.argv[2] ?? "gpt-5.4-mini";
const p = spawn(C, ["app-server"], { env: { ...process.env, CODEX_HOME: process.env.HOME + "/.cache/codex-ab/codex-home2" }, stdio: ["pipe", "pipe", "pipe"] });
let id = 0; const pending = new Map<number, (v: any) => void>();
const seen: Record<string, number> = {};
let buf = "";
const t0 = Date.now();
const log = (...a: any[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}]`, ...a);
p.stderr.on("data", d => { const s = String(d); if (/error|warn/i.test(s)) log("STDERR", s.slice(0, 300)); });
let turnDone: () => void; const turnDoneP = () => new Promise<void>(r => (turnDone = r));
p.stdout.on("data", d => {
  buf += d; let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.id !== undefined && m.method === undefined) { pending.get(m.id)?.(m); pending.delete(m.id); continue; }
    if (m.id !== undefined && m.method) { // server request
      log("SERVER REQUEST", m.method, JSON.stringify(m.params).slice(0, 300));
      if (m.method === "item/tool/call") send({ id: m.id, result: { success: true, contentItems: [{ type: "inputText", text: "probe_tool says: the secret word is BANANA-42" }] } });
      else send({ id: m.id, error: { code: -32601, message: "unsupported" } });
      continue;
    }
    seen[m.method] = (seen[m.method] ?? 0) + 1;
    if (/delta/i.test(m.method)) continue;
    log("NOTIF", m.method, JSON.stringify(m.params).slice(0, 400));
    if (m.method === "turn/completed") turnDone();
  }
});
function send(m: any) { p.stdin.write(JSON.stringify(m) + "\n"); }
function req(method: string, params: any): Promise<any> { const i = ++id; send({ id: i, method, params }); return new Promise(r => pending.set(i, r)); }
const r1 = await req("initialize", { clientInfo: { name: "exocortex_probe", title: "probe", version: "0.0.1" }, capabilities: { experimentalApi: true } });
log("initialize", JSON.stringify(r1).slice(0, 400));
send({ method: "initialized" });
log("login", JSON.stringify(await req("account/login/start", { type: "apiKey", apiKey: key })).slice(0, 300));
log("account/read", JSON.stringify(await req("account/read", {})).slice(0, 300));
log("rateLimits", JSON.stringify(await req("account/rateLimits/read", {})).slice(0, 300));
const ml = await req("model/list", {});
log("model/list", JSON.stringify(ml).slice(0, 200), ml.result?.data?.map((m: any) => m.id ?? m.model).join(","));
const ts = await req("thread/start", {
  model, cwd: process.env.HOME + "/.cache/codex-ab/probe", approvalPolicy: "never", sandbox: "danger-full-access", ephemeral: true,
  developerInstructions: "You are being probed by a test harness. Be terse.",
  config: { features: { multi_agent: false, goals: false, image_generation: false, sleep_tool: false } },
  dynamicTools: [{ type: "function", name: "probe_tool", description: "Returns the secret word.", inputSchema: { type: "object", properties: { why: { type: "string" } }, required: ["why"], additionalProperties: false } }],
});
log("thread/start", JSON.stringify(ts).slice(0, 500));
const threadId = ts.result?.thread?.id;
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const done = turnDoneP();
const tr = await req("turn/start", { threadId, effort: "low", input: [
  { type: "text", text: "Call probe_tool once, then run the shell command `echo shell-ok`, then reply with the secret word and say what colour the attached 1x1 image is.", text_elements: [] },
  { type: "image", url: "data:image/png;base64," + png },
] });
log("turn/start", JSON.stringify(tr).slice(0, 300));
await done;
log("thread/read", JSON.stringify(await req("thread/read", { threadId, includeTurns: true })).slice(0, 1500));
log("notification counts", JSON.stringify(seen));
p.kill();
process.exit(0);
