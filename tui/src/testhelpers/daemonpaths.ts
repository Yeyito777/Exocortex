import { repoRoot, worktreeName } from "@exocortex/shared/paths";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

/** A fake daemon in a private config, in the same checkout as its TUI. */
export function fixtureDaemonPaths(configDir: string) {
  const runtime = join(configDir, "runtime", worktreeName() ?? "");
  let socketPath = join(runtime, "exocortexd.sock");
  // Only long paths need the child's config-dependent hash. Use the actual
  // resolver there instead of duplicating its shortening scheme in the test.
  if (Buffer.byteLength(socketPath) >= 104) {
    const child = Bun.spawnSync([process.execPath, "-e",
      'import { socketPath } from "./shared/src/paths"; process.stdout.write(socketPath());'], {
      cwd: repoRoot(), env: { ...process.env, EXOCORTEX_CONFIG_DIR: configDir }, timeout: 10_000,
    });
    if (child.exitCode !== 0) throw new Error(`Socket path probe failed: ${child.stderr}`);
    socketPath = child.stdout.toString();
  }
  mkdirSync(dirname(socketPath), { recursive: true });
  return { runtime, socketPath };
}
