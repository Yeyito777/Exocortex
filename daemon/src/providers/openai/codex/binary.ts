/**
 * The Codex CLI Exocortex runs for the OpenAI Codex harness
 * (docs/codex-harness.md): the version pinned in daemon/package.json
 * (`@openai/codex`, installed by `bun install`), started directly from its
 * platform package so no Node is needed, with its own Codex home in the
 * instance's data directory. The owner's own `codex` and `~/.codex` are
 * never used.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readExocortexConfig } from "@exocortex/shared/config";
import { dataDir } from "@exocortex/shared/paths";

/** The pinned Codex CLI version; daemon/package.json pins the same. */
export const CODEX_CLI_VERSION = "0.177.3";

const PLATFORM_PACKAGES: Record<string, { pkg: string; triple: string }> = {
  "linux-x64": { pkg: "@openai/codex-linux-x64", triple: "x86_64-unknown-linux-musl" },
  "linux-arm64": { pkg: "@openai/codex-linux-arm64", triple: "aarch64-unknown-linux-musl" },
  "darwin-x64": { pkg: "@openai/codex-darwin-x64", triple: "x86_64-apple-darwin" },
  "darwin-arm64": { pkg: "@openai/codex-darwin-arm64", triple: "aarch64-apple-darwin" },
};

/** The pinned native binary inside node_modules, or null when it is not installed. */
export function pinnedCodexBinary(): string | null {
  const platform = PLATFORM_PACKAGES[`${process.platform}-${process.arch}`];
  if (!platform) return null;
  try {
    const fromDaemon = createRequire(join(import.meta.dir, "..", "..", "..", "..", "package.json"));
    const wrapper = fromDaemon.resolve("@openai/codex/package.json");
    const fromWrapper = createRequire(wrapper);
    const pkg = fromWrapper.resolve(`${platform.pkg}/package.json`);
    const binary = join(dirname(pkg), "vendor", platform.triple, "bin", "codex");
    return existsSync(binary) ? binary : null;
  } catch {
    return null;
  }
}

/** The Codex binary: `EXOCORTEX_CODEX_BIN`, `providers.openai.codexBinary`, or the pinned one. */
export function codexBinary(): string | null {
  const override = process.env.EXOCORTEX_CODEX_BIN?.trim();
  if (override) return override;
  const configured = readExocortexConfig().providers?.openai?.codexBinary?.trim();
  if (configured) return configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured;
  return pinnedCodexBinary();
}

export function codexMissingMessage(): string {
  return `The Codex CLI ${CODEX_CLI_VERSION} is not installed for Exocortex. Run \`bun install\` in the Exocortex checkout (it is pinned in daemon/package.json), or set providers.openai.harness to "native".`;
}

let harnessChoice: boolean | null = null;

/**
 * Whether OpenAI conversation turns run on the Codex harness
 * (`providers.openai.harness`, or `EXOCORTEX_OPENAI_HARNESS`). Read once per
 * daemon: the choice shapes each turn's prompt and tools, so it changes with a
 * restart, never under a running conversation.
 */
export function usesCodexHarness(): boolean {
  if (harnessChoice !== null) return harnessChoice;
  const override = process.env.EXOCORTEX_OPENAI_HARNESS?.trim();
  harnessChoice = override === "codex" || override === "native"
    ? override === "codex"
    : readExocortexConfig().providers?.openai?.harness === "codex";
  return harnessChoice;
}

/** For tests: force the harness choice (null reads the config again). */
export function setCodexHarnessForTest(value: boolean | null): void {
  harnessChoice = value;
}

/** Exocortex's own Codex home: sessions, logs and config, per daemon instance. */
export function codexHome(): string {
  return join(dataDir(), "codex-home");
}

export const CODEX_HOOK_SCRIPT = join(import.meta.dir, "hook.ts");

/** The hook command Codex runs before each of its tool calls. */
export function codexHookCommand(): string {
  return `${shellQuote(process.execPath)} ${shellQuote(CODEX_HOOK_SCRIPT)}`;
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

/**
 * Codex features Exocortex replaces or does not use: its subagents (exo), its
 * goals (Exocortex goals), memories, sleeping (chrono), image generation, the
 * browser and computer use, plugins and apps, and its self-updating daemon.
 */
export const DISABLED_CODEX_FEATURES = [
  "multi_agent_v2",
  "goals",
  "memories",
  "sleep_tool",
  "image_generation",
  "browser_use",
  "browser_use_external",
  "computer_use",
  "in_app_browser",
  "apps",
  "plugins",
  "remote_plugin",
  "daemon_updates",
  "daemon_auto_start",
] as const;

/**
 * Write the Codex home's config.toml: no stored credentials (the API key is
 * passed at sign-in and kept in memory), no update checks or analytics, the
 * replaced features off, and the safety hook. Made sure of on every
 * app-server start; the hook's trust entry is added through the app-server (server.ts).
 */
export function writeCodexConfig(home = codexHome()): string {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lines = [
    "# Written by Exocortex on every Codex start (daemon/src/providers/openai/codex/binary.ts).",
    `cli_auth_credentials_store = "ephemeral"`,
    "check_for_update_on_startup = false",
    "",
    "[analytics]",
    "enabled = false",
    "",
    "[features]",
    ...DISABLED_CODEX_FEATURES.map(feature => `${feature} = false`),
    "",
    // Codex's subagent tools, whichever version the model would pick.
    "[agents]",
    "enabled = false",
    "",
    "[[hooks.PreToolUse]]",
    `matcher = ".*"`,
    "[[hooks.PreToolUse.hooks]]",
    `type = "command"`,
    `command = ${tomlString(codexHookCommand())}`,
    "",
  ];
  const path = join(home, "config.toml");
  const content = lines.join("\n");
  if (!existsSync(path) || readFileSync(path, "utf8") !== content) writeFileSync(path, content, { mode: 0o600 });
  return path;
}
