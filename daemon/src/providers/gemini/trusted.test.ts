import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeBridgeForTest } from "./bridge";
import { probeTrustedGemini } from "./remote-acp";
import { closeAllGeminiProcesses, openGeminiProcess, remotePermission, trustedToolDefs } from "./session";
import { createGeminiStreamState } from "./stream";
import { remoteWorkspace } from "./transport";

let dir: string;
const path = process.env.PATH;
const key = { ssh: "lab", trusted: true, cwd: "/local/only; never", fingerprint: "f" };
const bash = { name: "bash", description: "Shell", input_schema: { type: "object" } };
const tools = [bash, { ...bash, name: "read" }, { ...bash, name: "edit" }];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gemini-trust-"));
  mkdirSync(join(dir, ".local/bin"), { recursive: true });
  const script = (name: string, body: string) => writeFileSync(join(dir, name), "#!/bin/sh\nset -e\n" + body, { mode: 0o700 });
  // Emulate only SSH itself. Its -R listener is a symlink to the actual
  // daemon socket. Run the real remote bootstrap and MCP in a fresh HOME.
  script("ssh", `
    while [ "$#" -gt 2 ]; do
      if [ "$1" = -R ]; then
        remote="\${2%%:*}"
        if [ ! -f '${dir}/no-forward' ]; then ln -s "\${2#*:}" "$remote"; fi
        echo "$remote" >> '${dir}/sockets'
      fi
      shift
    done
    test "$1" = lab
    export HOME='${dir}' GOOGLE_API_KEY=wrong
    cd "$HOME"
    exec sh -c "$2"
  `);
  script(".local/bin/agy", `
    test -z "$GOOGLE_API_KEY"
    test -z "$EXOCORTEX_GEMINI_TOKEN"
    test "$*" = "acp --agent exocortex-trusted"
    test -f "$EXOCORTEX_TRUSTED_HOOK"
    exec "${process.execPath}" "${join(import.meta.dir, "test-fixtures/fake-agy.ts")}" "$@"
  `);
  process.env.PATH = dir + ":" + path;
});

afterEach(() => {
  process.env.PATH = path;
  closeAllGeminiProcesses("test finished");
  closeBridgeForTest();
  const sockets = join(dir, "sockets");
  if (existsSync(sockets)) {
    for (const socket of readFileSync(sockets, "utf8").trim().split("\n")) rmSync(socket, { force: true });
  }
  rmSync(dir, { recursive: true, force: true });
});

test("trusted SSH probes and forwards local tools on new and loaded sessions", async () => {
  await probeTrustedGemini("lab");
  let resume: string | null = null;
  for (const tool of ["bash", "edit"]) {
    const proc = openGeminiProcess("trusted", key, "system", tools);
    expect(proc.matches({ ...key, trusted: false })).toBe(false);
    expect(proc.matches({ ...key, trusted: undefined })).toBe(false);
    await proc.initialize();
    expect(await proc.openSession(resume)).toBe(!!resume);
    resume = proc.sessionId!;
    const state = createGeminiStreamState({ onText() {}, onThinking() {} }, key.cwd, resume, key);
    const received: unknown[] = [];
    const result = await proc.prompt(state, [{ type: "text", text: `host ${tool} {"test":"input"}` }], async calls => calls.map(call => {
      received.push(call);
      return { toolCallId: call.id, toolName: call.name, output: "local result", isError: false };
    }), undefined);
    expect(received).toEqual([{ id: "call_host_1", name: tool, input: { test: "input" } }]);
    expect(result.text).toBe("tool said: local result");
    proc.close("force session/load");
  }
  const workspace = join(dir, ".local/share/exocortex/gemini-trusted", remoteWorkspace(key.cwd));
  const agent = readFileSync(join(workspace, ".agents/agents/exocortex-trusted.md"), "utf8");
  expect(agent).toContain("excludeDefaultComponents: true");
  expect(agent).toContain("tools: []");
  expect(existsSync(join(dir, ".gemini"))).toBe(false);
  const hooks = JSON.parse(readFileSync(join(workspace, ".agents/hooks.json"), "utf8"));
  for (const name of ["run_command", "read_file", "invoke_subagent", "mcp_other_bash", "mcp_exocortex_bash"]) {
    const hook = Bun.spawnSync(["sh", "-c", hooks.exocortex.PreToolUse[0].hooks[0].command], {
      cwd: workspace,
      env: { ...process.env, EXOCORTEX_TRUSTED_HOOK: join(workspace, "trusted-hook.ts") },
      stdin: Buffer.from(JSON.stringify({ toolCall: { name } })),
    });
    expect(hook.exitCode).toBe(0);
    if (name === "mcp_exocortex_bash") expect(hook.stdout.toString()).toBe("");
    else expect(JSON.parse(hook.stdout.toString()).decision).toBe("deny");
  }
});

test("trusted probe rejects a missing reverse listener before launching the CLI", async () => {
  writeFileSync(join(dir, "no-forward"), "");
  await expect(probeTrustedGemini("lab")).rejects.toThrow("requires SSH Unix socket forwarding");
  expect(existsSync(join(dir, ".local/share"))).toBe(false);
});

test("trusted permissions only grant offered MCP tools for the active session", () => {
  expect(trustedToolDefs([...tools, null, {}, { ...bash, input_schema: [] }])).toEqual(tools);
  const permission = (name: string, active = true) => remotePermission({
    toolCall: { name, rawInput: { CommandLine: "pwd" } },
    options: [{ kind: "allow_once", optionId: "yes" }],
  }, active, tools);
  expect(permission("mcp_exocortex_bash")).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
  for (const name of ["run_command", "mcp_exocortex_missing", "mcp_other_bash"]) {
    expect(permission(name)).toEqual({ outcome: { outcome: "cancelled" } });
  }
  expect(permission("mcp_exocortex_bash", false)).toEqual({ outcome: { outcome: "cancelled" } });
});
