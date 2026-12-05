import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateExocortexConfig } from "@exocortex/shared/config";
import { claudeCodeSafetyHooks, claudeCodeToolDenial, cleanedBashResponse, stripTerminalStrings } from "./safety-hooks";
import { resolveAppSandbox } from "../../app-sandbox";

describe("Claude Code tools honor the safety denylist", () => {
  test("Read, Grep, Bash, Edit and Write are refused the way Exocortex's own tools are", async () => {
    const root = mkdtempSync(join(tmpdir(), "exo-cc-safety-"));
    const secrets = join(root, "Sensitive");
    const workspace = join(root, "ws");
    mkdirSync(secrets);
    mkdirSync(workspace);
    const keys = join(secrets, "keys.sh");
    writeFileSync(keys, "x");
    updateExocortexConfig(config => {
      config.safety = { read: [keys], write: [keys], edit: [keys], grep: [keys], bash: [`*${keys}*`] };
    });
    try {
      expect(claudeCodeToolDenial("Read", { file_path: "../Sensitive/keys.sh" }, workspace)).toContain("Blocked by Exocortex safety denylist");
      expect(claudeCodeToolDenial("Grep", { pattern: "x", path: root }, workspace)).toContain("Blocked");
      expect(claudeCodeToolDenial("Bash", { command: `cat ${keys}` }, workspace)).toContain("Blocked");
      expect(claudeCodeToolDenial("Edit", { file_path: keys, old_string: "x", new_string: "y" }, workspace)).toContain("Blocked");
      expect(claudeCodeToolDenial("Write", { file_path: "../Sensitive/./keys.sh", content: "y" }, workspace)).toContain("Blocked");
      expect(claudeCodeToolDenial("Read", { file_path: "notes.md" }, workspace)).toBeNull();
      expect(claudeCodeToolDenial("mcp__exocortex__chrono", { action: "list" }, workspace)).toBeNull();

      const hook = claudeCodeSafetyHooks(workspace).PreToolUse![0]!.hooks[0]!;
      const denied = await hook({
        hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: keys }, tool_use_id: "t",
        session_id: "s", transcript_path: "", cwd: workspace,
      } as never, "t", { signal: new AbortController().signal });
      expect(denied).toMatchObject({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } });
      const allowed = await hook({
        hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "ok.md" }, tool_use_id: "t",
        session_id: "s", transcript_path: "", cwd: workspace,
      } as never, "t", { signal: new AbortController().signal });
      expect(allowed).toEqual({});
    } finally {
      updateExocortexConfig(config => { delete config.safety; });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a started and an adopted process register the same hook shape", () => {
    // Adoption re-sends hook registrations; the SDK numbers callbacks in order,
    // so the shape must not depend on anything but the matcher list, and the
    // PreToolUse callback stays first for processes older daemons started.
    const started = claudeCodeSafetyHooks("/a");
    const adopted = claudeCodeSafetyHooks("/b", resolveAppSandbox({}, "/b"));
    expect(Object.keys(started)).toEqual(["PreToolUse", "PostToolUse"]);
    expect(Object.keys(started)).toEqual(Object.keys(adopted));
    for (const event of ["PreToolUse", "PostToolUse"] as const) {
      expect(started[event]!.map(m => m.hooks.length)).toEqual(adopted[event]!.map(m => m.hooks.length));
    }
  });
});

const postToolUse = (toolName: string, response: unknown) => ({
  hook_event_name: "PostToolUse", tool_name: toolName, tool_input: { command: "cd /tmp && ls" }, tool_response: response,
  tool_use_id: "t", session_id: "s", transcript_path: "", cwd: "/w",
}) as never;

describe("terminal control strings never reach the model", () => {
  test("OSC strings go, with either terminator; text, colors and lone escapes stay", () => {
    expect(stripTerminalStrings("\x1b]779;/home/u/work\x07a.txt\n")).toBe("a.txt\n");
    expect(stripTerminalStrings("x\x1b]8;;https://e.com\x1b\\link\x1b]8;;\x1b\\y")).toBe("xlinky");
    expect(stripTerminalStrings("\x1b[31mred\x1b[0m")).toBe("\x1b[31mred\x1b[0m");
    expect(stripTerminalStrings("plain ] 779; text")).toBe("plain ] 779; text");
  });

  test("Bash output is replaced only when it had some", async () => {
    const response = { stdout: "\x1b]779;/tmp\x07hello", stderr: "\nShell cwd was reset to /w", interrupted: false, isImage: false };
    expect(cleanedBashResponse(response)).toEqual({ ...response, stdout: "hello" });
    expect(cleanedBashResponse({ stdout: "hello", stderr: "" })).toBeNull();
    expect(cleanedBashResponse("text")).toBeNull();

    const hook = claudeCodeSafetyHooks("/w").PostToolUse![0]!;
    expect(hook.matcher).toBe("Bash");
    const signal = { signal: new AbortController().signal };
    expect(await hook.hooks[0]!(postToolUse("Bash", response), "t", signal)).toEqual({
      hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: { ...response, stdout: "hello" } },
    });
    expect(await hook.hooks[0]!(postToolUse("Bash", { stdout: "hello", stderr: "" }), "t", signal)).toEqual({});
    expect(await hook.hooks[0]!(postToolUse("Read", response), "t", signal)).toEqual({});
  });
});

describe("an app conversation's sandbox confines Claude Code's file tools", () => {
  test("writes stay in writable paths outside read-only ones; hidden paths are not read", async () => {
    const root = mkdtempSync(join(tmpdir(), "exo-cc-sandbox-"));
    const workspace = join(root, "ws");
    mkdirSync(join(workspace, "reference"), { recursive: true });
    mkdirSync(join(workspace, "private"), { recursive: true });
    mkdirSync(join(root, "cache"));
    const sandbox = resolveAppSandbox({ writable: [join(root, "cache")], readOnly: ["reference"], hidden: ["private"] }, workspace);
    const hook = claudeCodeSafetyHooks(workspace, sandbox).PreToolUse![0]!.hooks[0]!;
    const call = (tool_name: string, tool_input: Record<string, unknown>) => hook({
      hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: workspace,
    } as never, "t", { signal: new AbortController().signal }) as Promise<unknown>;
    const denied = (reason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: expect.stringContaining(reason) } });
    try {
      expect(await call("Write", { file_path: "src/A.java", content: "x" })).toEqual({});
      expect(await call("Write", { file_path: join(root, "cache", "x"), content: "x" })).toEqual({});
      expect(await call("Write", { file_path: "reference/notes.md", content: "x" })).toEqual(denied("is read-only"));
      expect(await call("Edit", { file_path: join(root, "elsewhere.txt"), old_string: "a", new_string: "b" })).toEqual(denied("only "));
      expect(await call("Write", { file_path: "../ws/../escape.txt", content: "x" })).toEqual(denied("outside"));
      expect(await call("Read", { file_path: "reference/notes.md" })).toEqual({});
      expect(await call("Read", { file_path: "/etc/hostname" })).toEqual({});
      expect(await call("Read", { file_path: "private/key" })).toEqual(denied("is hidden"));
      expect(await call("Grep", { pattern: "x" })).toEqual(denied("would read"));
      expect(await call("Grep", { pattern: "x", path: "reference" })).toEqual({});
      expect(await call("Glob", { pattern: "**/*" })).toEqual(denied("would read"));
      expect(await call("Glob", { pattern: "**/*", path: "reference" })).toEqual({});
      expect(await call("Glob", { pattern: "*", path: "private" })).toEqual(denied("is hidden"));
      // The user's private directories (here the temp directory the workspace is in) are not read.
      expect(await call("Read", { file_path: join(root, "elsewhere.txt") })).toEqual(denied("private files"));
      expect(await call("Read", { file_path: join(root, "cache", "x") })).toEqual({});
      // A symlink out of the workspace is followed.
      symlinkSync(root, join(workspace, "up"));
      expect(await call("Write", { file_path: "up/elsewhere.txt", content: "x" })).toEqual(denied("outside"));
      // Bash is left to the OS sandbox.
      expect(await call("Bash", { command: "touch /etc/x" })).toEqual({});
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
