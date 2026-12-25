import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { dirname, join, resolve } from "path";
import { log } from "./log";
import type { LoadedTool, Manifest } from "./external-tools-types";

function loadManifest(toolDir: string): LoadedTool | null {
  const manifestPath = join(toolDir, "manifest.json");

  try {
    const raw = readFileSync(manifestPath, "utf-8");
    const data = JSON.parse(raw);

    // Validate required fields
    if (
      typeof data.name !== "string" || !data.name ||
      typeof data.bin !== "string" || !data.bin ||
      typeof data.systemHint !== "string" ||
      typeof data.display !== "object" || !data.display ||
      typeof data.display.label !== "string" ||
      typeof data.display.color !== "string"
    ) {
      log("warn", `external-tools: invalid manifest at ${manifestPath} — skipping`);
      return null;
    }

    // Validate optional auth field
    if (data.auth !== undefined) {
      const providers = data.auth && typeof data.auth === "object" && Array.isArray(data.auth.providers)
        ? data.auth.providers
        : null;
      if (!providers || providers.some((provider: unknown) => typeof provider !== "string" || provider.trim().length === 0)) {
        log("warn", `external-tools: invalid auth config in ${manifestPath} — ignoring auth`);
        data.auth = undefined;
      } else {
        data.auth = { providers: [...new Set(providers.map((provider: string) => provider.trim()))] };
      }
    }

    // Validate optional daemon field
    if (data.daemon !== undefined) {
      if (typeof data.daemon !== "object" || typeof data.daemon.command !== "string" || !data.daemon.command) {
        log("warn", `external-tools: invalid daemon config in ${manifestPath} — ignoring daemon`);
        data.daemon = undefined;
      }
    }

    const binPath = resolve(toolDir, data.bin);
    const binDir = dirname(binPath);

    if (!existsSync(binPath)) {
      log("warn", `external-tools: binary not found at ${binPath} (declared in ${manifestPath}) — skipping`);
      return null;
    }

    return {
      manifest: data as Manifest,
      binDir,
      toolDir,
    };
  } catch (err) {
    // A checkout need not declare a tool.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    const msg = err instanceof Error ? err.message : String(err);
    log("warn", `external-tools: failed to read ${manifestPath}: ${msg}`);
    return null;
  }
}

/** Both reload and watch discovery follow worktree links. Ordinary entries
 * already carry their type in the directory listing. */
export function externalToolDirectories(dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const dirs: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) dirs.push(path);
    else if (entry.isSymbolicLink()) {
      try {
        if (statSync(path).isDirectory()) dirs.push(path);
      } catch { /* dangling or unreadable link */ }
    }
  }
  return dirs;
}

export function scanExternalTools(dir: string): LoadedTool[] {
  const tools: LoadedTool[] = [];
  for (const toolDir of externalToolDirectories(dir)) {
    const tool = loadManifest(toolDir);
    if (tool) tools.push(tool);
  }

  // Sort by name for deterministic ordering
  tools.sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
  return tools;
}

export function getToolReloadKey(tools: LoadedTool[]): string {
  return JSON.stringify(tools.map((tool) => ({
    name: tool.manifest.name,
    bin: tool.manifest.bin,
    systemHint: tool.manifest.systemHint,
    display: tool.manifest.display,
    daemon: tool.manifest.daemon ?? null,
    binDir: tool.binDir,
    toolDir: tool.toolDir,
  })));
}
