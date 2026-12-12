import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readExocortexConfig, writeExocortexConfig } from "@exocortex/shared/config";
import { setClaudeAccountsFileForTests } from "./accounts";
import { changeClaudeRouting, claudeRoutingSettings, parseSubscriptionEnd } from "./routing-settings";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "exo-claude-routing-"));
  const accounts = join(dir, "accounts.json");
  writeFileSync(accounts, JSON.stringify({ accounts: [{ id: "max2", configDir: join(dir, "max2") }] }));
  setClaudeAccountsFileForTests(accounts);
  writeExocortexConfig({ theme: "whale" });
});

afterEach(() => {
  setClaudeAccountsFileForTests(null);
  writeExocortexConfig({});
  rmSync(dir, { recursive: true, force: true });
});

describe("Claude routing settings, changed at runtime", () => {
  test("unset: pace, no ends, nothing paused", () => {
    expect(claudeRoutingSettings()).toEqual({ mode: { kind: "pace" }, accounts: {} });
  });

  test("route sets the mode in config.json, keeping the rest of it", () => {
    expect(changeClaudeRouting({ action: "route", mode: "prefer", target: "max2" })).toEqual({
      done: "Routing is now prefer max2: new work goes to \"max2\" while it can take it, otherwise by weekly pace.",
    });
    expect(claudeRoutingSettings().mode).toEqual({ kind: "prefer", account: "max2" });
    expect(readExocortexConfig().theme).toBe("whale");
    changeClaudeRouting({ action: "route", mode: "order" });
    expect(claudeRoutingSettings().mode).toEqual({ kind: "order" });
    changeClaudeRouting({ action: "route", mode: "pace" });
    expect(claudeRoutingSettings().mode).toEqual({ kind: "pace" });
  });

  test("route refuses an unknown account or mode", () => {
    expect(changeClaudeRouting({ action: "route", mode: "prefer", target: "max9" })).toEqual({ error: "There is no Claude account \"max9\" (accounts: main, max2)." });
    expect("error" in changeClaudeRouting({ action: "route", mode: "prefer" })).toBe(true);
    expect("error" in changeClaudeRouting({ action: "route" })).toBe(true);
    expect(claudeRoutingSettings().mode).toEqual({ kind: "pace" });
  });

  test("ends sets and clears an account's subscription end", () => {
    const iso = "2026-12-15T12:00:00-05:00";
    expect("done" in changeClaudeRouting({ action: "ends", target: "max2", endsAt: iso }, Date.parse(iso) - 1000)).toBe(true);
    expect(claudeRoutingSettings().accounts.max2).toEqual({ subscriptionEndsAt: Date.parse(iso), paused: false });
    expect(readExocortexConfig().providers?.anthropic?.accounts?.max2?.subscriptionEndsAt).toBe(iso);
    changeClaudeRouting({ action: "ends", target: "max2", endsAt: null });
    expect(claudeRoutingSettings().accounts).toEqual({});
    expect(readExocortexConfig().providers?.anthropic?.accounts).toBeUndefined();
    expect("error" in changeClaudeRouting({ action: "ends", target: "max2", endsAt: "next tuesday" })).toBe(true);
  });

  test("pause and resume", () => {
    changeClaudeRouting({ action: "pause", target: "main" });
    expect(claudeRoutingSettings().accounts.main).toEqual({ subscriptionEndsAt: null, paused: true });
    changeClaudeRouting({ action: "resume", target: "main" });
    expect(claudeRoutingSettings().accounts).toEqual({});
  });

  test("a bare date is the end of that day, local time; a time needs an offset", () => {
    expect(parseSubscriptionEnd("2026-12-15")).toBe(new Date(2026, 11, 15, 23, 59, 59).getTime());
    expect(parseSubscriptionEnd("2026-12-15T12:00:00-05:00")).toBe(Date.parse("2026-12-15T17:00:00Z"));
    expect(parseSubscriptionEnd("2026-12-15T17:00:00Z")).toBe(Date.parse("2026-12-15T17:00:00Z"));
    expect(parseSubscriptionEnd("2026-12-15T12:00:00")).toBeNull();
    expect(parseSubscriptionEnd("2026-02-31")).toBeNull();
  });
});
