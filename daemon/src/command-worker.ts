/** Work for commands.ts off the daemon's main thread: starts and collects commands, and reads the chat list's table ahead at boot. */

import { startCommand, type CommandResult, type CommandSpec } from "./command-run";
import { readTableAhead } from "./table-read-ahead";

export type CommandRequest = { id: number; run: CommandSpec } | { id: number; kill: true } | { id: number; readAhead: { path: string; table: string; column: string } };
export type CommandReply =
  | { id: number; result: Omit<CommandResult, "stdout" | "stderr"> & { stdout: Uint8Array; stderr: Uint8Array } }
  | { id: number; pages: number }
  | { id: number; error: { message: string; code?: string } };

declare const self: Worker;
const running = new Map<number, () => void>();
const reply = (message: CommandReply) => self.postMessage(message);

self.onmessage = async ({ data }: MessageEvent<CommandRequest>) => {
  if ("kill" in data) return running.get(data.id)?.();
  try {
    if ("readAhead" in data) return reply({ id: data.id, pages: readTableAhead(data.readAhead.path, data.readAhead.table, data.readAhead.column) });
    const { kill, done } = startCommand(data.run);
    running.set(data.id, kill);
    reply({ id: data.id, result: await done });
  } catch (error) {
    reply({ id: data.id, error: { message: error instanceof Error ? error.message : String(error), code: (error as { code?: string }).code } });
  } finally {
    running.delete(data.id);
  }
};
