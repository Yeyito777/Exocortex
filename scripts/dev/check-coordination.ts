import { Database } from "bun:sqlite";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Only share a success when the checkout stayed still for the whole run.
// Include tracked and untracked files, even staged edits and deletions. ctime
// also catches edits reverted while a worker had the file open.
export function checkInputs(root: string): string {
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim());
    return result.stdout.toString();
  };
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(Bun.revision);
  hash.update(git("rev-parse", "--verify", "HEAD"));
  hash.update(git("rev-parse", "--verify", "origin/main"));
  // Ignore per-command identity, but keep test settings, PATH and tool versions.
  for (const key of Object.keys(process.env).sort()) {
    if (/^(CODEX_(THREAD_ID|SESSION_ID|TOOL_CALL_ID)|EXOCORTEX_(CHECK_SCOPE|PARENT_CONV_ID|WORKSPACE)|INVOCATION_ID|PWD|OLDPWD|_|SHLVL)$/.test(key)) continue;
    hash.update(JSON.stringify([key, process.env[key]]));
  }
  for (const path of git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0")) {
    if (!path) continue;
    const stat = lstatSync(join(root, path), { bigint: true, throwIfNoEntry: false });
    // Bun 1.5 rewrites snapshot files even when all expectations match.
    if (path.endsWith(".snap") && stat?.isFile()) {
      hash.update(JSON.stringify([path, stat.mode.toString(), stat.size.toString()]));
      hash.update(readFileSync(join(root, path)));
    } else {
      hash.update(JSON.stringify([path, stat?.ino.toString(), stat?.ctimeNs.toString(), stat?.size.toString()]));
    }
  }
  return hash.digest("hex");
}

type Location = "Kitsune" | "local";
type Coordination = { joined: true; location: Location } | { joined: false; finish: (ok: boolean, location?: Location) => void };

/**
 * The SQLite writer lock belongs to the running check. A crash releases it
 * automatically. Only callers that actually waited can join its success.
 * A changed checkout, failed run or missing state means reselect and run.
 */
export async function coordinateChecks(cache: string, snapshot: () => string, timeoutMs: number): Promise<Coordination | undefined> {
  let db: Database | undefined;
  try {
    const deadline = performance.now() + timeoutMs;
    db = new Database(join(cache, "changed.sqlite"));
    db.exec("PRAGMA busy_timeout=0");
    // data_version changes only on a commit by another connection. A
    // waiter whose leader was killed cannot pick up a previous success.
    const version = db.query("PRAGMA data_version");
    const before = version.values()[0][0];
    let waited = false;
    let interval = 5;
    for (;;) {
      try {
        db.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if ((error as { code?: string }).code !== "SQLITE_BUSY" || performance.now() >= deadline) throw error;
        if (!waited) console.log("check: waiting for --changed in this checkout");
        waited = true;
        await Bun.sleep(interval);
        interval = Math.min(interval * 2, 200);
      }
    }
    db.exec("CREATE TABLE IF NOT EXISTS passed_v2 (inputs TEXT, location TEXT)");
    const inputs = snapshot();
    if (waited && version.values()[0][0] !== before) {
      const row = db.query<{ location: Location }, [string]>("SELECT location FROM passed_v2 WHERE inputs = ?").get(inputs);
      if (row) {
        db.close();
        return { joined: true, location: row.location };
      }
    }
    const lock = db;
    return {
      joined: false,
      finish(ok, location = "local") {
        try {
          lock.exec("DELETE FROM passed_v2");
          if (ok && inputs === snapshot()) {
            lock.query("INSERT INTO passed_v2 VALUES (?, ?)").run(inputs, location);
          }
          lock.exec("COMMIT");
        } catch (error) {
          console.warn("check: could not share result:", error);
        } finally {
          lock.close();
        }
      },
    };
  } catch (error) {
    db?.close();
    console.warn("check: running independently:", error);
    return undefined;
  }
}
