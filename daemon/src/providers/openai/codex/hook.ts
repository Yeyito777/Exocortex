/**
 * Codex PreToolUse hook for the Codex harness (binary.ts writes it into
 * Exocortex's own Codex home, so it runs only for Exocortex's Codex): applies
 * the safety denylist (safety.ts). Prints a deny decision, or nothing.
 */

import { codexHookOutput, codexToolDenial, type CodexHookInput } from "./safety";

let output = "";
try {
  output = codexHookOutput(codexToolDenial(JSON.parse(await Bun.stdin.text()) as CodexHookInput));
} catch {
  output = "";
}
// Bun.write waits for the pipe; process.stdout.write before exit can be dropped.
if (output) await Bun.write(Bun.stdout, `${output}\n`);
process.exit(0);
