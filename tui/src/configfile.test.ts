import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { configDir } from "@exocortex/shared/paths";
import { exocortexConfigPath, readExocortexConfig } from "@exocortex/shared/config";
import { flushConfig, isWritingConfig, readConfig, updateConfig, updateConfigInBackground } from "./configfile";

const path = exocortexConfigPath();
const file = () => JSON.parse(readFileSync(path, "utf8"));
const put = (config: object) => writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
const toggle = (on: boolean) => updateConfigInBackground(config => { config.tui = { ...config.tui, showAllMessages: on }; });
async function writeSettled(): Promise<void> {
  const deadline = performance.now() + 2000;
  while (isWritingConfig() && performance.now() < deadline) await Bun.sleep(1);
  expect(isWritingConfig()).toBe(false);
}
let original: string;
beforeEach(() => { readExocortexConfig(); original = readFileSync(path, "utf8"); put({ theme: "whale", tui: { clock: "24h" } }); });
afterEach(() => { chmodSync(configDir(), 0o700); flushConfig(); writeFileSync(path, original); });

test("a background change is seen at once and lands, keeping permissions and other keys", async () => {
  chmodSync(path, 0o640);
  toggle(true);
  expect(readConfig().tui).toEqual({ clock: "24h", showAllMessages: true });
  await writeSettled();
  expect(file()).toEqual({ theme: "whale", tui: { clock: "24h", showAllMessages: true } });
  expect(statSync(path).mode & 0o777).toBe(0o640);
  chmodSync(path, 0o600);
});

test("an edit made between the key press and the write is kept", async () => {
  toggle(true);
  put({ theme: "edited" });
  expect(readConfig()).toEqual({ theme: "edited", tui: { showAllMessages: true } } as never);
  await writeSettled();
  expect(file()).toEqual({ theme: "edited", tui: { showAllMessages: true } });
});

test("after a failed write, later edits are read and survive the exit's flush", async () => {
  chmodSync(configDir(), 0o500);
  toggle(true);
  await writeSettled();
  chmodSync(configDir(), 0o700);
  expect(file().tui.showAllMessages).toBeUndefined();
  put({ theme: "by hand", tui: { clock: "12h" } });
  expect(readConfig()).toEqual({ theme: "by hand", tui: { clock: "12h", showAllMessages: true } } as never);
  flushConfig();
  expect(file()).toEqual({ theme: "by hand", tui: { clock: "12h", showAllMessages: true } });
  // Nothing is left to reapply over the next edit.
  put({ theme: "again" });
  flushConfig();
  expect(file()).toEqual({ theme: "again" });
});

test("a half-saved file is left alone, and the change waits for the whole one", async () => {
  writeFileSync(path, '{ "theme": "wha');
  toggle(true);
  await writeSettled();
  flushConfig();
  expect(readFileSync(path, "utf8")).toBe('{ "theme": "wha');
  put({ theme: "whale" });
  flushConfig();
  expect(file()).toEqual({ theme: "whale", tui: { showAllMessages: true } });
});

test("a setting written at once comes after the changes still waiting", async () => {
  toggle(true);
  updateConfig(config => { config.theme = "other"; });
  await writeSettled();
  expect(file()).toEqual({ theme: "other", tui: { clock: "24h", showAllMessages: true } });
  expect(readdirSync(configDir()).filter(name => name.endsWith(".tmp"))).toEqual([]);
});
