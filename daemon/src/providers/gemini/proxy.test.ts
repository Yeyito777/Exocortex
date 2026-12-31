import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as shellRunner from "../../tools/shell-runner";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { streamMessage } from "./api";
import { sshAgy } from "./cli";
import { planGeminiPrompt } from "./prompt";
import { configureGeminiProxyStatus, geminiProxyAlias, probeGeminiProxy, setGeminiProxy } from "./proxy";
import { getGeminiProcess, remotePermission } from "./session";
import { remoteWorkspace } from "./transport";
import { clearUsage, geminiUsageAvailability, noteGeminiQuotaRefusal } from "./usage";

const env = { ...process.env };
let dir: string;
const cwd = "/local/workspace; echo never";
const callbacks = { onText() {}, onThinking() {} };
const options = { workingDirectory: cwd, tools: [], tracking: { source: "conversation" as const, conversationId: "ssh-test" } };
const messages = [{ role: "user" as const, content: "hello" }];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gemini-ssh-"));
  mkdirSync(join(dir, ".local/bin"), { recursive: true });
  const script = (name: string, source: string) => writeFileSync(join(dir, name), "#!/bin/sh\nset -e\n" + source, { mode: 0o700 });
  // Run the actual SSH command in a separate fake home. No agy on the client.
  script("ssh", `
    while [ "$#" -gt 2 ]; do shift; done
    echo "$1" >> '${dir}/targets'
    if [ "$1" = other ]; then export FAKE_AGY_SIGNED_OUT=1; fi
    if [ "$1" = down ]; then echo unreachable >&2; exit 255; fi
    export HOME='${dir}' GOOGLE_API_KEY=wrong
    cd "$HOME"
    exec sh -c "$2"
  `);
  script(".local/bin/agy", `
    test -z "$GOOGLE_API_KEY"
    test -z "$EXOCORTEX_GEMINI_TOKEN"
    if [ "$1" = acp ]; then
      test "$#" = 1
      echo "$PWD" >> "$HOME/dirs"
    fi
    exec "${process.execPath}" "${join(import.meta.dir, "test-fixtures/fake-agy.ts")}" "$@"
  `);
  process.env.EXOCORTEX_AGY_BIN = join(dir, "no-local-agy");
  process.env.PATH = dir + ":" + env.PATH;
});

afterEach(() => {
  configureGeminiProxyStatus(null);
  clearUsage();
  setGeminiProxy(null);
  for (const key of ["PATH", "EXOCORTEX_AGY_BIN", "FAKE_AGY_SIGNED_OUT"]) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  rmSync(dir, { recursive: true, force: true });
});

test("SSH agent and helper sessions work without a local login or a local workspace", async () => {
  expect(() => sshAgy("-oBad", "models")).toThrow();
  const args = sshAgy("lab", "acp", cwd);
  expect(args.join(" ")).not.toContain(cwd);
  expect(args).toContain("ClearAllForwardings=yes");
  expect(args).toContain("ForwardAgent=no");
  expect(args).not.toContain("-R");
  await probeGeminiProxy("lab");
  expect(geminiProxyAlias()).toBeNull();
  setGeminiProxy("lab");
  const agent = await streamMessage(messages, "gemini-4-neon", callbacks, options);
  expect(agent.text).toEndWith(": hello");
  expect(agent.assistantProviderData?.gemini?.ssh).toBe("lab");
  const history = [...messages, { role: "assistant" as const, content: agent.text, providerData: agent.assistantProviderData }];
  expect(planGeminiPrompt(history, cwd, "lab").resume).toBeTruthy();
  expect(planGeminiPrompt(history, cwd, "lab", true).resume).toBeNull();
  expect(planGeminiPrompt(history, cwd, "other").resume).toBeNull();
  expect(planGeminiPrompt(history, cwd).resume).toBeNull();
  const helper = await streamMessage(messages, "gemini-4-neon", callbacks);
  expect(helper.text).toContain("hello");
  const root = join(dir, ".local/share/exocortex/gemini");
  expect(readFileSync(join(dir, "dirs"), "utf8").trim().split("\n")).toEqual([join(root, "helpers"), join(root, remoteWorkspace(cwd)), join(root, "helpers")]);
  expect(getGeminiProcess("ssh-test")).toBeDefined();
  setGeminiProxy(null);
  expect(getGeminiProcess("ssh-test")).toBeUndefined();
  await expect(streamMessage(messages, "gemini-4-neon", callbacks, options)).rejects.toThrow("not installed");
});

test("SSH starts directly under a managed daemon without needing the local user bus", async () => {
  const scope = spyOn(shellRunner, "outsideDaemonUnit").mockImplementation(() => {
    throw new Error("systemd-run cannot use the minimal SSH environment");
  });
  try {
    await probeGeminiProxy("lab");
    expect(scope).not.toHaveBeenCalled();
  } finally {
    scope.mockRestore();
  }
});

test("a failed probe keeps the route; SSH failure never starts a local agent", async () => {
  setGeminiProxy("lab");
  await expect(probeGeminiProxy("down")).rejects.toThrow("unreachable");
  expect(geminiProxyAlias()).toBe("lab");
  await expect(probeGeminiProxy("other")).rejects.toThrow("Sign in");
  const errors: string[] = [];
  configureGeminiProxyStatus((target, error) => { if (error) errors.push(target); });
  setGeminiProxy("down");
  await expect(streamMessage(messages, "gemini-4-neon", callbacks, options)).rejects.toThrow("unreachable");
  expect(errors).toEqual(["down"]);
  expect(readFileSync(join(dir, "targets"), "utf8").trim().split("\n")).toEqual(["down", "other", "down"]);
});

test("a quota refusal stays with its SSH alias across route changes", () => {
  setGeminiProxy("lab");
  const resetAt = Date.now() + 20_000;
  noteGeminiQuotaRefusal(null, resetAt, { refresh: false });
  setGeminiProxy("other");
  expect(geminiUsageAvailability(null).ready).toBe(true);
  setGeminiProxy("lab");
  expect(geminiUsageAvailability(null)).toEqual({ ready: false, resetAt });
});

test("remote tool permission is scoped to one recognized call in an active session", () => {
  const options = [{ kind: "allow_always", optionId: "always" }, { kind: "allow_once", optionId: "once" }, { kind: "reject_once", optionId: "no" }];
  const request = { options, toolCall: { name: "run_command", rawInput: { CommandLine: "pwd" } } };
  const rejected = { outcome: { outcome: "selected", optionId: "no" } };
  expect(remotePermission(request, true)).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
  expect(remotePermission(request, false)).toEqual(rejected);
  expect(remotePermission({ ...request, toolCall: { name: "invoke_subagent", rawInput: { text: "bad" } } }, true)).toEqual(rejected);
  expect(remotePermission({ ...request, toolCall: { name: "run_command", rawInput: {} } }, true)).toEqual(rejected);
});
