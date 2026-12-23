import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand, startCommandWorker, stopCommandWorker } from "./commands";

afterEach(stopCommandWorker);

// The same promises in the calling thread (command line, tests) and in the daemon's worker.
for (const where of ["in this thread", "in the worker"]) describe(`runCommand ${where}`, () => {
  const run: typeof runCommand = (argv, options) => {
    if (where === "in the worker") startCommandWorker();
    return runCommand(argv, options);
  };
  const sh = (script: string) => ["sh", "-c", script];

  test("output, exit code, input, environment and directory come through", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "exo-commands-")));
    try {
      const input = new Uint8Array([0, 255, 10, 200]);
      const copied = await run(["cat"], { stdin: input });
      expect(copied).toMatchObject({ exitCode: 0, signal: null, timedOut: false });
      expect([...copied.stdout]).toEqual([...input]);
      // The caller still has its bytes.
      expect(input.length).toBe(4);

      const result = await run(sh('pwd; echo "$WHAT"; echo problem >&2; exit 3'), { cwd: dir, env: { ...process.env, WHAT: "value" } });
      expect(result.stdout.toString()).toBe(`${dir}\nvalue\n`);
      expect(result.stderr.toString()).toBe("problem\n");
      expect(result.exitCode).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("this process's environment as it is now, unless told otherwise", async () => {
    startCommandWorker();
    process.env.EXO_COMMANDS_TEST = "set later";
    try {
      expect((await run(sh('echo "$EXO_COMMANDS_TEST"'))).stdout.toString()).toBe("set later\n");
      expect((await run(sh('echo "[$EXO_COMMANDS_TEST]"'), { env: { PATH: process.env.PATH } })).stdout.toString()).toBe("[]\n");
    } finally {
      delete process.env.EXO_COMMANDS_TEST;
    }
  });

  test("a missing program is an ENOENT error", async () => {
    await expect(run(["exo-no-such-program"])).rejects.toMatchObject({ code: "ENOENT", message: expect.stringContaining("not found") });
  });

  test("a timeout and an abort kill it", async () => {
    expect(await run(["sleep", "30"], { timeoutMs: 50, killSignal: "SIGKILL" })).toMatchObject({ exitCode: 137, signal: "SIGKILL", timedOut: true });
    const controller = new AbortController();
    const running = run(["sleep", "30"], { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    expect(await running).toMatchObject({ signal: "SIGTERM", timedOut: false });
    expect(await run(["sleep", "30"], { signal: controller.signal })).toMatchObject({ signal: "SIGTERM" });
  });

  test("many at once each get their own output", async () => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => run(sh(`echo ${i}`))));
    expect(results.map(result => result.stdout.toString())).toEqual(Array.from({ length: 20 }, (_, i) => `${i}\n`));
  });
});

test("a command goes on when the worker stops; its caller hears that the result is lost", async () => {
  const dir = mkdtempSync(join(tmpdir(), "exo-commands-"));
  try {
    startCommandWorker();
    const running = runCommand(["sh", "-c", `touch started; sleep 0.2; touch finished`], { cwd: dir });
    const outcome = running.catch((error: Error) => error.message);
    while (!existsSync(join(dir, "started"))) await Bun.sleep(2);
    stopCommandWorker();
    expect(await outcome).toContain("Command result lost");
    for (let i = 0; !existsSync(join(dir, "finished")) && i < 500; i++) await Bun.sleep(10);
    expect(existsSync(join(dir, "finished"))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
