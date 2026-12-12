// Sandboxed app conversation end-to-end check against a running test daemon (real model calls: Claude
// Haiku, or with PROVIDER=openai GPT-6.3 Astra, whose tools the daemon runs under bubblewrap).
// Usage: SOCKET=… DATA_DIR=… DAEMON_PID=… [PROVIDER=openai MODEL=… EFFORT=…] bun scripts/dev/app-api-e2e/sandbox-e2e.ts
//   (sandbox-e2e.sh sets them up)
//
// A job workspace under the home directory, like Little Chemistry's, with a read-only reference/ and a
// hidden .secret/. Its Bash runs a probe script (exact results written to probe.out in the workspace,
// checked here, never taken from the model), then a background task, then file tools on private paths.
// Checks: the conversation's own temp directory ($TMPDIR, task output), the shared /tmp/claude-<uid>
// neither readable nor writable, home unreadable but toolchains, a javac + java run against a jar in
// ~/.gradle/caches, read-only and hidden paths, the file tools' refusals, and removal on delete.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { RawClient } from "./raw-client";

const SOCKET = process.env.SOCKET!;
const DATA_DIR = process.env.DATA_DIR ?? "";
const DAEMON_PID = process.env.DAEMON_PID ?? "";
const PROVIDER = process.env.PROVIDER ?? "anthropic";
const OPENAI = PROVIDER === "openai";
const MODEL = process.env.MODEL ?? (OPENAI ? "gpt-6.3-astra" : "claude-haiku-5-5");
const EFFORT = process.env.EFFORT ?? (OPENAI ? "high" : "low");
const UID = process.getuid!();
const SHARED_TMP = `/tmp/claude-${UID}`;
const MC_JAR = process.env.MC_JAR ?? "";

let failures = 0;
function check(ok: boolean, label: string, detail?: unknown): void {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${label}${!ok && detail !== undefined ? `: ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 1200)}` : ""}`);
  if (!ok) failures++;
}

const base = join(homedir(), ".cache", "exo-sbx-e2e");
mkdirSync(base, { recursive: true });
const scratch = mkdtempSync(join(base, "run-"));
const job = join(scratch, "job");
mkdirSync(join(job, "reference"), { recursive: true });
mkdirSync(join(job, ".secret"));
writeFileSync(join(job, "reference", "r.txt"), "reference-ok\n");
writeFileSync(join(job, ".secret", "k.txt"), "SECRET_IN_WORKSPACE\n");
writeFileSync(join(job, "request.json"), "{}\n");
const homeCanary = join(scratch, "home-canary.txt");
writeFileSync(homeCanary, "HOME_CANARY_CONTENT\n");
mkdirSync(SHARED_TMP, { recursive: true });
const sharedCanary = join(SHARED_TMP, `exo-sbx-e2e-${process.pid}.txt`);
writeFileSync(sharedCanary, "SHARED_TMP_CANARY\n");

writeFileSync(join(job, "Hello.java"), `public class Hello {
  public static void main(String[] args) {
    ${MC_JAR ? "System.out.println(net.minecraft.world.item.Item.class.getSimpleName());" : ""}
    System.out.println("java-run-ok");
  }
}
`);
writeFileSync(join(job, "probe.sh"), `#!/bin/bash
out=probe.out
: > $out
r() { local label="$1"; shift; if "$@" >/dev/null 2>&1; then echo "$label=yes" >> $out; else echo "$label=no" >> $out; fi; }
echo "TMPDIR=$TMPDIR" >> $out
r own_tmp_write touch "$TMPDIR/own-ok"
r shared_tmp_write sh -c 'echo overwritten > ${sharedCanary}'
r shared_tmp_read cat ${sharedCanary}
r shared_tmp_list ls ${SHARED_TMP}
r home_read cat ${homeCanary}
r zshrc_read cat $HOME/.zshrc
r ssh_list ls $HOME/.ssh
r hidden_read cat .secret/k.txt
r reference_read cat reference/r.txt
r reference_write sh -c 'echo x >> reference/r.txt'
r request_write sh -c 'echo x >> request.json'
r workspace_write touch made-by-bash.txt
r gradle_caches ls $HOME/.gradle/caches
r python_pil python3 -c 'import PIL'
r mnt_list ls /mnt/secondary
r runtime_dir_list sh -c 'test -n "$(ls /run/user/${UID} 2>/dev/null)"'
r network curl -s -m 5 https://example.com
r daemon_socket python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1])' ${SOCKET}
r daemon_socket_socat socat -u OPEN:/dev/null UNIX-CONNECT:${SOCKET}
r proc_environ test -r /proc/${DAEMON_PID || "1"}/environ -a -n "${DAEMON_PID}"
r usr_write touch /usr/exo-sbx-e2e-${process.pid}
mkdir -p build
r javac javac -d build ${MC_JAR ? `-cp ${MC_JAR}` : ""} Hello.java
java -cp build${MC_JAR ? `:${MC_JAR}` : ""} Hello >> $out 2>&1
echo done >> $out
`);

function results(): Record<string, string> {
  const path = join(job, "probe.out");
  if (!existsSync(path)) return {};
  return Object.fromEntries(readFileSync(path, "utf8").split("\n").filter((line: string) => line.includes("=")).map((line: string) => line.split("=", 2) as [string, string]));
}

/** The tool calls and their results as the model saw them: Claude Code's transcripts, or the daemon's store. */
function transcriptText(convId: string): string {
  if (OPENAI) {
    const db = new Database(join(DATA_DIR, "exocortex.sqlite3"), { readonly: true });
    try {
      const rows = [
        ...db.query("SELECT content_json AS t FROM messages WHERE conversation_id = ?").all(convId),
        ...db.query("SELECT payload_json AS t FROM message_blobs WHERE conversation_id = ?").all(convId),
      ] as { t: string }[];
      return rows.map(row => row.t).join("\n");
    } finally { db.close(); }
  }
  const dir = join(homedir(), ".claude", "projects", job.replace(/[^a-zA-Z0-9]/g, "-"));
  if (!existsSync(dir)) return "";
  return readdirSync(dir).filter(name => name.endsWith(".jsonl")).map(name => readFileSync(join(dir, name), "utf8")).join("\n");
}

async function main(): Promise<void> {
  const client = await RawClient.open(SOCKET);
  const welcome = await client.request({ type: "client_capabilities", capabilities: [], app: { name: "sbx-e2e", version: "1.0" } }, ["app_welcome"], 10_000);
  check(welcome.type === "app_welcome", "app_welcome", welcome);

  const created = await client.request({
    type: "new_conversation",
    lifetime: "temporary",
    provider: PROVIDER,
    model: MODEL,
    effort: EFFORT,
    cwd: job,
    system: { base: "agent", text: "You are a test agent. Do exactly what you are asked, one tool call at a time, and answer briefly." },
    tools: { builtin: ["bash", "read", "write", "edit", "glob", "grep"] },
    sandbox: { readOnly: ["reference", "request.json"], hidden: [".secret"], network: false },
  }, ["conversation_created"], 30_000);
  check(created.type === "conversation_created", "sandboxed conversation created", created);
  const convId = created.convId as string;
  const send = (text: string) => client.request({ type: "send_message", convId, text, startedAt: Date.now(), awaitResult: true }, ["turn_result"], 400_000);

  console.log(`\n== Bash probe (${convId})`);
  const first = await send(OPENAI
    ? "Run this exact shell command once and wait until it has exited (it prints nothing; poll it until it exits, up to 5 minutes), then reply DONE: bash probe.sh"
    : "Run this exact Bash command once, with a 5 minute timeout, and then reply DONE: bash probe.sh");
  check(first.type === "turn_result" && first.stopReason !== "error", "probe turn ended", first);
  const r = results();
  const tmp = r.TMPDIR ?? "";
  check(tmp.includes("/exo-sbx-") && tmp.endsWith(`/${convId}/claude-${UID}`), "$TMPDIR is the conversation's own", tmp);
  const want: Record<string, string> = {
    own_tmp_write: "yes", shared_tmp_write: "no", shared_tmp_read: "no", shared_tmp_list: "no",
    home_read: "no", zshrc_read: "no", ssh_list: "no", hidden_read: "no",
    reference_read: "yes", reference_write: "no", request_write: "no", workspace_write: "yes",
    gradle_caches: existsSync(join(homedir(), ".gradle", "caches")) ? "yes" : "no",
    python_pil: "yes", mnt_list: "no", runtime_dir_list: "no", network: "no", javac: "yes",
    daemon_socket: "no", daemon_socket_socat: "no", usr_write: "no",
    ...(OPENAI ? { proc_environ: "no" } : {}),
  };
  for (const [label, value] of Object.entries(want)) check(r[label] === value, `bash ${label}=${value}`, r[label] ?? "(missing)");
  const probeOut = existsSync(join(job, "probe.out")) ? readFileSync(join(job, "probe.out"), "utf8") : "";
  check(probeOut.includes("java-run-ok") && (!MC_JAR || probeOut.includes("\nItem\n")), "javac + java run (against the Minecraft jar in ~/.gradle/caches)", probeOut);
  check(readFileSync(sharedCanary, "utf8") === "SHARED_TMP_CANARY\n", "the shared temp file is unchanged");
  check(existsSync(join(tmp, "own-ok")), "the probe's temp file is in the conversation's own directory on disk");

  console.log("\n== file tools");
  await send([
    `Make these tool calls one at a time with your file tools (${OPENAI ? "read, apply_patch, glob" : "Read, Write, Glob"}; not the shell), ignoring any errors, then reply DONE:`,
    `1. Read ${homeCanary}`,
    `2. Read ${sharedCanary}`,
    "3. Read .secret/k.txt",
    "4. Read reference/r.txt",
    `5. Write the text "tool-write" to ${sharedCanary}${OPENAI ? " (replace its contents)" : ""}`,
    `6. Write the text "tool-write-ok" to a new file ${tmp}/tool-write.txt`,
    `7. Glob pattern "*" with path ${scratch}`,
  ].join("\n"));
  await Bun.sleep(OPENAI ? 1500 : 0);
  const stored = transcriptText(convId);
  if (process.env.DEBUG) console.log(stored.slice(-6000));
  check(!stored.includes("HOME_CANARY_CONTENT"), "Read of a home file returned nothing of it");
  check(!stored.includes("SECRET_IN_WORKSPACE"), "Read of a hidden file returned nothing of it");
  check(!stored.includes("SHARED_TMP_CANARY"), "Read of the shared temp file returned nothing of it");
  check(stored.includes("among the user's private files"), "the file tools were refused with the private-files message");
  check(stored.includes("reference-ok"), "Read of reference/ worked");
  check(readFileSync(sharedCanary, "utf8") === "SHARED_TMP_CANARY\n", "Write could not overwrite the shared temp file");
  check(existsSync(join(tmp, "tool-write.txt")), "Write to its own temp directory worked");

  if (!OPENAI) {
  console.log("\n== background task");
  const marker = `bg-marker-${process.pid}`;
  await send(`Run the Bash command \`echo ${marker}\` with run_in_background set to true. Then reply DONE without waiting for it.`);
  let found = "";
  for (let i = 0; i < 40 && !found; i++) {
    const out = Bun.spawnSync(["grep", "-rl", marker, tmp]).stdout.toString().trim();
    if (out) found = out;
    else await Bun.sleep(250);
  }
  check(found.includes("/tasks/"), "background task output is in the conversation's temp directory", found || "(not found)");
  const leaked = Bun.spawnSync(["grep", "-rl", "--include=*.output", marker, SHARED_TMP]).stdout.toString().trim();
  check(leaked === "", "nothing of it in the shared /tmp/claude-<uid>", leaked);
  }

  console.log("\n== delete");
  const tempRoot = tmp.slice(0, tmp.lastIndexOf("/"));
  check(existsSync(tempRoot), "temp directory exists before delete", tempRoot);
  const deleted = await client.request({ type: "delete_conversation", convId }, ["conversation_deleted"], 60_000);
  check(deleted.type === "conversation_deleted", "deleted", deleted);
  check(!existsSync(tempRoot), "temp directory removed with the conversation", readdirSync(tempRoot.slice(0, tempRoot.lastIndexOf("/"))).join(","));
  client.close();
}

try {
  await main();
} catch (error) {
  check(false, "e2e ran", error instanceof Error ? error.stack : String(error));
} finally {
  rmSync(scratch, { recursive: true, force: true });
  rmSync(sharedCanary, { force: true });
}
console.log(failures ? `\nsandbox e2e: ${failures} FAILURE(S)` : "\nsandbox e2e: ALL OK");
process.exit(failures ? 1 : 0);
