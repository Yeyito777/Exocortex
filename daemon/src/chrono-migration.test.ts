import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chronoDir, configDir } from "@exocortex/shared/paths";
import { chronoMigrationInternalsForTest, migrateLegacyCronJobs } from "./chrono-migration";
import { chronoInternalsForTest, listChronoSchedules } from "./chrono-service";

afterEach(() => {
  chronoInternalsForTest.reset();
  rmSync(join(configDir(), "cron"), { recursive: true, force: true });
  rmSync(chronoDir(), { recursive: true, force: true });
});

describe("legacy cron migration", () => {
  test("reads legacy headers and infers literal conversation owners", () => {
    const content = `#!/bin/bash\n# schedule: 0 8 * * 1,3,5\n# description: AI digest\n# timeout: 3600\nexo send hi -c 1772101534021-6d8ske\n`;
    expect(chronoMigrationInternalsForTest.parseHeaders(content)).toEqual({
      schedule: "0 8 * * 1,3,5",
      description: "AI digest",
      timeoutSeconds: 3600,
    });
    expect(chronoMigrationInternalsForTest.inferredConversationId(content)).toBe("1772101534021-6d8ske");
  });

  test("infers a shell CONV_ID assignment", () => {
    expect(chronoMigrationInternalsForTest.inferredConversationId('CONV_ID="1774169062894-038twc"\nexo send hi -c "$CONV_ID"'))
      .toBe("1774169062894-038twc");
  });

  function script(name = "demo.sh"): string {
    const dir = join(configDir(), "cron");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, "#!/bin/bash\n# schedule: */30 * * * *\nprintf demo\n", { mode: 0o700 });
    return path;
  }

  test("a refused schedule save leaves every legacy source discoverable on retry", async () => {
    const sources = [script("one.sh"), script("two.sh")];
    const path = chronoInternalsForTest.statePath();
    mkdirSync(path, { recursive: true });
    try {
      await expect(Promise.resolve(migrateLegacyCronJobs())).rejects.toThrow();
      expect(sources.map(existsSync)).toEqual([true, true]);
      expect(listChronoSchedules()).toHaveLength(2);
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
    // The schedules may still be known in memory. Retry the write before cleaning up.
    expect(await migrateLegacyCronJobs()).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8")).schedules).toHaveLength(2);
    expect(sources.map(existsSync)).toEqual([false, false]);
  });

  test.each(["edited", "replaced", "disabled"])("leave a script %s during the schedule save alone", async change => {
    const path = script();
    const original = readFileSync(path, "utf8");
    const migration = migrateLegacyCronJobs();
    expect(existsSync(path)).toBe(true);
    if (change === "edited") writeFileSync(path, original.replace("demo", "edit"));
    if (change === "replaced") renameSync(script("replacement.sh"), path);
    if (change === "disabled") chmodSync(path, 0o600);
    expect(await migration).toBe(1);
    expect(readFileSync(path, "utf8")).toBe(change === "edited" ? original.replace("demo", "edit") : original);
  });

  test("a damaged copy keeps its original without delaying another migration", async () => {
    const source = script("first.sh"), other = script("second.sh");
    const migration = migrateLegacyCronJobs();
    const first = listChronoSchedules().find(schedule => schedule.title === "first")!;
    if (first.target.kind !== "command") throw new Error("expected command target");
    const copy = JSON.parse(first.target.command.match(/&& bash (.+)$/)![1]);
    writeFileSync(copy, "changed while saving");
    expect(await migration).toBe(2);
    expect(readFileSync(source, "utf8")).toContain("printf demo");
    expect(existsSync(other)).toBe(false);
    expect(await migrateLegacyCronJobs()).toBe(0);
    expect(readFileSync(copy, "utf8")).toContain("printf demo");
    expect(existsSync(source)).toBe(false);
  });

  test("atomically imports executable scripts as durable command soft-wakes", async () => {
    const legacyDir = join(configDir(), "cron");
    mkdirSync(legacyDir, { recursive: true });
    const source = join(legacyDir, "backup.sh");
    writeFileSync(source, "#!/bin/bash\n# schedule: */30 * * * *\n# description: Backup data\n# timeout: 180\nprintf ok\n");
    chmodSync(source, 0o700);

    const migration = migrateLegacyCronJobs(Date.parse("2026-07-11T12:01:00Z"));
    expect(existsSync(source)).toBe(true);
    expect(await migration).toBe(1);
    const saved = JSON.parse(readFileSync(chronoInternalsForTest.statePath(), "utf8"));
    expect(saved.schedules[0].id).toBe(listChronoSchedules()[0].id);
    expect(existsSync(source)).toBe(false);
    const schedules = listChronoSchedules();
    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toMatchObject({
      title: "Backup data",
      recurrence: { kind: "cron", expression: "*/30 * * * *" },
      target: { kind: "command", timeoutMs: 180_000 },
      source: "legacy-cron",
    });
    if (schedules[0].target.kind !== "command") throw new Error("expected command target");
    const migratedPathLiteral = schedules[0].target.command.match(/&& bash (.+)$/)?.[1];
    expect(migratedPathLiteral).toBeDefined();
    expect(existsSync(JSON.parse(migratedPathLiteral!))).toBe(true);
  });
});
