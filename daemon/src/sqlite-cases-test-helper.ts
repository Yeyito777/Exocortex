import { expect } from "bun:test";
import { basename, join } from "node:path";

/** The backend of a plain daemon test, unless the caller opted into SQLite. */
export function configuredCaseStore(): "inline" | "json" {
  return process.env.EXOCORTEX_CONVERSATION_STORE?.trim().toLowerCase() === "sqlite" ? "inline" : "json";
}

/**
 * Run related .cases.ts files in one isolated process per store. Each gets
 * a fresh config dir. The two defaults exercise SQLite writes on the main
 * thread and on the writer thread used by the daemon. `timeout` kills a
 * hung child in time to report its output.
 */
export async function runSqliteCases(file: string | readonly string[], passes: number, {
  timeout = 50_000, args = [] as string[], stores = ["inline", "writer"], smallWindows = false,
} = {}): Promise<void> {
  const files = typeof file === "string" ? [file] : file;
  await Promise.all(stores.map(async store => {
    const child = Bun.spawn([
      process.execPath, "test", ...args, ...(store === "writer" ? ["--preload", join(import.meta.dir, "../test/with-writer.ts")] : []), ...files,
    ], {
      cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe", timeout,
      env: {
        ...process.env,
        EXOCORTEX_CONVERSATION_STORE: store === "json" ? "json" : "sqlite",
        EXOCORTEX_TEST_CONFIG_READY: "", EXOCORTEX_CONFIG_DIR: "",
        EXOCORTEX_TEST_SMALL_WINDOWS: smallWindows ? "1" : "",
      },
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const output = `${files.map(path => basename(path)).join(", ")}, ${store}:\n${Bun.stripANSI(stdout + stderr)}`;
    expect(code, output).toBe(0);
    expect(output).toMatch(/^ *0 fail\r?$/m);
    expect(output).toMatch(new RegExp(`^ *${passes} pass\\r?$`, "m"));
  }));
}
