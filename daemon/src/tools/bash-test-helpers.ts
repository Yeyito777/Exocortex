import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

/**
 * A shell wait that ends once release() runs, so a command cannot finish
 * before the test acts on it. It gives up after ~30 s if a failed test never releases it.
 */
export function gate(): { wait: string; path: string; release: () => void; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "exo-bash-gate-"));
  const path = join(dir, "open");
  return {
    path,
    wait: `i=0; until [ -e '${path}' ] || [ $i -ge 3000 ]; do sleep 0.01; i=$((i + 1)); done`,
    release: () => writeFileSync(path, ""),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
