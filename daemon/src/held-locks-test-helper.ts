import { readFileSync, statSync } from "node:fs";

/**
 * The POSIX locks this process holds on `files` (Linux). /proc/locks is read in
 * pieces while other processes lock and unlock, so a line can come twice or be
 * missed: what any of several reads shows is held.
 */
export function heldLocks(files: string[]): string[] {
  const held = new Set<string>();
  for (let i = 0; i < 5; i++) for (const line of readFileSync("/proc/locks", "utf8").split("\n")) {
    if (line.includes(` ${process.pid} `) && files.some(file => line.includes(`:${statSync(file).ino} `))) held.add(line.slice(line.indexOf("POSIX")));
  }
  return [...held].sort();
}
