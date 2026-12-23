/** Starts and collects commands for commands.ts, off the daemon's main thread. */

import { startCommand, type CommandResult, type CommandSpec } from "./command-run";

export type CommandRequest = { id: number; run: CommandSpec } | { id: number; kill: true };
export type CommandReply =
  | { id: number; result: Omit<CommandResult, "stdout" | "stderr"> & { stdout: Uint8Array; stderr: Uint8Array } }
  | { id: number; error: { message: string; code?: string } };

declare const self: Worker;
const running = new Map<number, () => void>();
const reply = (message: CommandReply) => self.postMessage(message);

self.onmessage = async ({ data }: MessageEvent<CommandRequest>) => {
  if ("kill" in data) return running.get(data.id)?.();
  try {
    const { kill, done } = startCommand(data.run);
    running.set(data.id, kill);
    reply({ id: data.id, result: await done });
  } catch (error) {
    reply({ id: data.id, error: { message: error instanceof Error ? error.message : String(error), code: (error as { code?: string }).code } });
  } finally {
    running.delete(data.id);
  }
};
