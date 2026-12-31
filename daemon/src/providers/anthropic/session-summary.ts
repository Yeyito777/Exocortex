import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { dataDir } from "@exocortex/shared/paths";
import { claudeSessionDir } from "./session-reminders";
import { CLAUDE_SESSION_ALIASES_FILE, claudeSessionAlias } from "./session-prune";
import type { AnthropicAssistantProviderData } from "./types";

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

/**
 * A session can be shared by several forks and extend past a rewind. Only
 * trust a compaction on the parent chain of the recorded resume point. Never
 * copy native conversational entries or read forward to a newer summary.
 */
export async function readClaudeSummary(
  point: AnthropicAssistantProviderData["anthropic"], signal?: AbortSignal,
  dir = claudeSessionDir(point.cwd, point.account ?? "main"),
): Promise<string | undefined> {
  if (!UUID.test(point.sessionId) || !UUID.test(point.resumeAt)) return;
  try {
    let path = join(dir, point.sessionId + ".jsonl");
    const info = await stat(path).catch(() => null);
    if (!info) {
      const alias = claudeSessionAlias(join(dataDir(), CLAUDE_SESSION_ALIASES_FILE), point.sessionId);
      if (!alias || !UUID.test(alias)) return;
      path = join(dir, alias + ".jsonl");
    }
    // This is an optional hint. Bound disk work even for unpruned sessions.
    if ((info ?? await stat(path)).size > 64 * 1024 * 1024) return;
    const parents = new Map<string, string>();
    const summaries = new Map<string, string>();
    const boundaries = new Set<string>();
    const stream = createReadStream(path, { signal });
    try {
      for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
        if (!line.includes('"uuid"')) continue;
        const row = JSON.parse(line);
        if (row.isSidechain || typeof row.uuid !== "string") continue;
        if (row.type === "system" && row.subtype === "compact_boundary") boundaries.add(row.uuid);
        if (row.type === "user" && row.isCompactSummary === true && typeof row.message?.content === "string") {
          summaries.set(row.uuid, row.message.content);
        }
        if (typeof row.parentUuid === "string") parents.set(row.uuid, row.parentUuid);
        if (row.uuid === point.resumeAt) break;
      }
    } finally {
      stream.destroy();
    }
    let summary: string | undefined;
    for (let id: string | undefined = point.resumeAt; id; ) {
      if (boundaries.has(id)) return summary;
      summary ??= summaries.get(id);
      const parent: string | undefined = parents.get(id);
      parents.delete(id);
      id = parent;
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    // A missing, incomplete or damaged session still has a canonical transcript.
  }
}
