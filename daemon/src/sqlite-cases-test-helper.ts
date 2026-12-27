import { expect } from "bun:test";
import { basename, join } from "node:path";

/**
 * Run a .cases.ts file against the SQLite store in processes of its own, side
 * by side: its writes made on the main thread, and by its writer (as in the
 * daemon). Each gets a fresh config dir. `timeout` kills a hung child in time
 * to report its output.
 */
export async function runSqliteCases(file: string, passes: number, {
  timeout = 50_000, args = [] as string[], stores = ["inline", "writer"], smallWindows = false,
} = {}): Promise<void> {
  await Promise.all(stores.map(async store => {
    const child = Bun.spawn([
      process.execPath, "test", ...args, ...(store === "writer" ? ["--preload", join(import.meta.dir, "../test/with-writer.ts")] : []), file,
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
    const output = `${basename(file)}, ${store}:\n${stdout}${stderr}`;
    expect(code, output).toBe(0);
    expect(output).toContain("0 fail");
    expect(output).toContain(`${passes} pass`);
  }));
}
