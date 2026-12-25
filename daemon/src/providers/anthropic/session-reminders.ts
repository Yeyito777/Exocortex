/**
 * What Claude Code tells the model mid-turn in its own name ("The user hasn't
 * heard from you in a while…", "One of your commands was slow…"). Its message
 * stream leaves these out; its session file has them, as attachment entries
 * written before the request that carries them. So the file's new part is read
 * as each response starts, off the main thread: on a busy disk that read took
 * up to 0.6 s (Dec 25 2026).
 */
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { isProviderProxied } from "../../provider-proxy/route";
import { getClaudeAccount, mainClaudeConfigDir } from "./accounts";
import { claudeProjectDirName } from "./session-prune";

/** A reminder comes after the tool results it follows, so a longer new part is read from its end. */
const MAX_READ_BYTES = 256 * 1024;

/** Without the access time (Linux only): storing it makes a read wait for the disk's journal. */
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOATIME ?? 0);

/** Where an account's Claude Code keeps the session files of a working directory. */
export function claudeSessionDir(cwd: string, account: string): string {
  // Under /proxy the local Claude Code runs in the main configuration directory.
  const configDir = isProviderProxied("anthropic") ? mainClaudeConfigDir() : getClaudeAccount(account)?.configDir ?? mainClaudeConfigDir();
  return join(configDir, "projects", claudeProjectDirName(cwd));
}

/** The reminder a session file line holds, given at `since` or later; null for any other line. */
function reminderIn(line: string, since: number): string | null {
  // Text quoted inside a tool result has its quotes escaped, so it never matches.
  if (!line.includes('"type":"attachment"') || !line.includes('_reminder"')) return null;
  try {
    const { type, attachment, timestamp, isSidechain } = JSON.parse(line);
    if (type !== "attachment" || isSidechain || !String(attachment?.type).endsWith("_reminder") || !(Date.parse(timestamp) >= since)) return null;
    const text = attachment.text ?? attachment.content;
    return typeof text === "string" && text.trim() ? text.trim() : null;
  } catch {
    return null;
  }
}

/** Reads one turn's reminders out of a session file, each once. */
export class SessionReminders {
  private offset = 0;

  /**
   * `dir`: where the session file is (`claudeSessionDir`, which reads the
   * accounts file). `since`: when the turn started; a resumed session's file
   * also holds earlier turns.
   */
  constructor(private readonly dir: string, private readonly since: number = Date.now()) {}

  /** The reminders added since the last call, which must have ended. */
  async take(sessionId: string): Promise<string[]> {
    let handle: FileHandle | undefined;
    try {
      handle = await open(join(this.dir, `${sessionId}.jsonl`), READ_FLAGS);
      const { size } = await handle.stat();
      const from = Math.max(this.offset, size - MAX_READ_BYTES);
      if (size <= from) return [];
      const buffer = Buffer.allocUnsafe(size - from);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, from);
      // A line still being written is read next time.
      const end = buffer.subarray(0, bytesRead).lastIndexOf(10) + 1;
      this.offset = from + end;
      return buffer.toString("utf8", 0, end).split("\n").flatMap(line => reminderIn(line, this.since) ?? []);
    } catch {
      return [];
    } finally {
      await handle?.close().catch(() => {});
    }
  }
}
