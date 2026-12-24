/**
 * Write tool — write content to a file.
 *
 * Creates the file if it doesn't exist, overwrites if it does.
 * Parent directories are created automatically.
 * Relative paths resolve from the trusted execution-context cwd.
 */

import { mkdir, writeFile } from "fs/promises";
import { dirname, isAbsolute, resolve } from "path";
import { refuseLiveDatabase } from "../live-database";
import type { Tool, ToolExecutionContext, ToolResult, ToolSummary } from "./types";
import { getString, summarizeParams } from "./util";
import { log } from "../log";
import { toolTextSource } from "./tool-text";

// ── Execution ──────────────────────────────────────────────────────

async function executeWrite(input: Record<string, unknown>, context?: ToolExecutionContext): Promise<ToolResult> {
  const requestedPath = getString(input, "file_path");
  const content = getString(input, "content");

  if (!requestedPath) return { output: "Error: missing 'file_path' parameter", isError: true };
  if (content == null) return { output: "Error: missing 'content' parameter", isError: true };
  const filePath = isAbsolute(requestedPath)
    ? requestedPath
    : resolve(context?.cwd ?? process.cwd(), requestedPath);

  try {
    await refuseLiveDatabase(filePath);
    const file = Bun.file(filePath);
    const existed = await file.exists();

    // Create parent directories if needed
    const dir = dirname(filePath);
    if (dir && dir !== filePath) {
      try { await mkdir(dir, { recursive: true }); } catch { /* directory may already exist */ }
    }

    // Not Bun.write: it writes a small file on the calling thread, which may wait for the disk.
    await writeFile(filePath, content);

    const lines = content.split("\n").length;
    const bytes = Buffer.byteLength(content, "utf-8");
    const action = existed ? "Updated" : "Created";
    return { output: `${action} ${filePath} (${lines} lines, ${bytes} bytes)`, isError: false };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log("error", `writeFile: ${filePath}: ${msg}`);
    return { output: `Error writing ${filePath}: ${msg}`, isError: true };
  }
}

// ── Summary ────────────────────────────────────────────────────────

function summarize(input: Record<string, unknown>): ToolSummary {
  const filePath = getString(input, "file_path") ?? "";
  return { label: "Write", detail: summarizeParams(filePath, input, ["file_path", "content"]) };
}

// ── Tool definition ────────────────────────────────────────────────

const TEXT = toolTextSource("write");

export const write: Tool = {
  name: "write",
  get description() { return TEXT.description(); },
  get systemHint() { return TEXT.hint(); },
  parallelSafety: "exclusive",
  defaultTimeoutMs: 30_000,
  inputSchema: {
    type: "object",
    properties: {
      file_path: { type: "string", description: "Path to the file to write (relative paths resolve from the conversation workspace)" },
      content: { type: "string", description: "The content to write to the file" },
    },
    required: ["file_path", "content"],
  },
  display: {
    label: "Write",
    color: "#c792ea",  // soft purple
  },
  summarize,
  execute: executeWrite,
};
