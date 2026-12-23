import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { configDir } from "@exocortex/shared/paths";
import { exocortexConfigPath, readExocortexConfig } from "@exocortex/shared/config";
import { flushConfig, readConfig, updateConfig, updateConfigInBackground } from "./configfile";

const path = exocortexConfigPath();
const file = () => JSON.parse(readFileSync(path, "utf8"));
const put = (config: object) => writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
const toggle = (on: boolean) => updateConfigInBackground(config => { config.tui = { ...config.tui, showAllMessages: on }; });
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
}
let original: string;
beforeEach(() => { readExocortexConfig(); original = readFileSync(path, "utf8"); put({ theme: "whale", tui: { clock: "24h" } }); });
afterEach(() => { chmodSync(configDir(), 0o700); flushConfig(); writeFileSync(path, original); });

test("a background change is seen at once and lands, keeping permissions and other keys", async () => {
  chmodSync(path, 0o640);
  toggle(true);
  expect(readConfig().tui).toEqual({ clock: "24h", showAllMessages: true });
  await until(() => file().tui.showAllMessages === true);
  expect(file()).toEqual({ theme: "whale", tui: { clock: "24h", showAllMessages: true } });
  expect(statSync(path).mode & 0o777).toBe(0o640);
  chmodSync(path, 0o600);
});

test("an edit made between the key press and the write is kept", async () => {
  for (let ticks = 0; ticks < 10; ticks++) {
    put({ theme: "whale" });
    toggle(true);
    for (let i = 0; i < ticks; i++) await tick();
    // An editor's save: it may or may not have seen the change land.
    const edited = { ...file(), theme: `edited ${ticks}` };
    put(edited);
    toggle(false);
    expect(readConfig().theme).toBe(`edited ${ticks}`);
    // Both, in the end: an edit that met the rename is put back by a second write.
    await until(() => file().tui?.showAllMessages === false && file().theme === `edited ${ticks}`);
    await Bun.sleep(5);
    expect(file()).toMatchObject({ theme: `edited ${ticks}`, tui: { showAllMessages: false } });
  }
});

test("after a failed write, later edits are read and survive the exit's flush", async () => {
  chmodSync(configDir(), 0o500);
  toggle(true);
  for (let i = 0; i < 20; i++) await tick();
  await Bun.sleep(20);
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
  await Bun.sleep(20);
  flushConfig();
  expect(readFileSync(path, "utf8")).toBe('{ "theme": "wha');
  put({ theme: "whale" });
  flushConfig();
  expect(file()).toEqual({ theme: "whale", tui: { showAllMessages: true } });
});

test("a setting written at once comes after the changes still waiting", async () => {
  toggle(true);
  updateConfig(config => { config.theme = "other"; });
  await Bun.sleep(30);
  expect(file()).toEqual({ theme: "other", tui: { clock: "24h", showAllMessages: true } });
  expect(readdirSync(configDir()).filter(name => name.endsWith(".tmp"))).toEqual([]);
});
