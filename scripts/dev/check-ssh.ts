import { checkInputs } from "./check-coordination";

export const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** Recreate an exact branch point and its working diff from a trusted seed.
 * No archive of the checkout, ignored config, user data or local environment. */
export function prepareCheck(root: string, base?: string, seed?: string) {
  function git(...args: string[]) {
    const result = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim());
    return result.stdout;
  }
  const before = checkInputs(root);
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z").toString().split("\0")[0];
  if (untracked) throw new Error(`untracked file: ${untracked}. Review new source files and git add -N those to include.`);
  const ref = base === undefined
    ? git("merge-base", "HEAD", "origin/main").toString().trim()
    : git("rev-parse", "--verify", "--end-of-options", base + "^{commit}").toString().trim();
  const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none"];
  function delta(from: string, to?: string) {
    const refs = to ? [from, to, "--"] : [from, "--"];
    for (const path of git(...diff, "--name-only", "-z", ...refs).toString().split("\0").filter(Boolean)) {
      if (/^(?:config\/(?!system\.base\.md$|config\.example\.json$|chrono\/\.gitkeep$)|(?:external|helper)-tools\/.*\/)|(?:^|\/)(?:\.env(?:\..*)?|secrets?|node_modules)(?:\/|$)|\.(?:env|secrets?|pem|key|sqlite3?)$/i.test(path)) {
        throw new Error(`refusing to send local data over SSH: ${path}`);
      }
      // Automatic runs only send source and tests. The worker's read-only
      // test dependencies must match both the base and the working tree.
      if (seed && (!/^(?:(?:shared|daemon|tui|scripts|test|docs)\/.*\.(?:tsx?|[cm]?js|sh|md|json|snap|txt|css|html)|(?:AGENTS|README|CLAUDE)\.md)$/.test(path)
        || /(?:^|\/)(?:package\.json|.*(?:credential|secret|private[-_]?key|login|token).*\.json)$/i.test(path))) throw new Error("needs a local check");
    }
    return git(...diff, "--binary", "--full-index", "--src-prefix=a/", "--dst-prefix=b/", ...refs);
  }
  const baseline = seed && seed !== ref ? delta(seed, ref) : Buffer.alloc(0);
  const tree = git("rev-parse", ref + "^{tree}").toString().trim();
  const patch = delta(ref);
  if (before !== checkInputs(root)) throw new Error("checkout changed while preparing the SSH check");
  return { before, ref, baseline, tree, patch };
}

/** Use a trusted machine's existing Git objects. Only a tracked diff crosses
 * SSH. In particular never rsync a checkout containing live config or logins. */
export async function checkOverSsh(root: string, host: string, base: string | undefined, args: string[]): Promise<number> {
  if (!/^[a-z0-9_][a-z0-9._@:-]*$/i.test(host)) throw new Error("expected an SSH host or user@host");
  const { before, ref, patch } = prepareCheck(root, base);
  const seed = process.env.EXOCORTEX_CHECK_REPO;
  if (seed && !seed.startsWith("/")) throw new Error("EXOCORTEX_CHECK_REPO must be an absolute path on the remote host");
  const command = `set -eu
umask 077
work=$(mktemp -d "\${TMPDIR:-/tmp}/exck.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
trap 'exit 1' HUP INT TERM
cat > "$work/changes"
test "$(wc -c < "$work/changes")" -eq ${patch.length} || { echo 'check: incomplete patch' >&2; exit 1; }
test "$(bun -e 'console.log(Bun.revision)')" = ${quote(Bun.revision)} || { echo 'check: use the same Bun revision on both machines' >&2; exit 1; }
git -c core.hooksPath=/dev/null clone -q --no-checkout --shared -- ${seed ? quote(seed) : '"$HOME/Workspace/exocortex"'} "$work/repo"
cd "$work/repo"
git -c core.hooksPath=/dev/null checkout -q --detach ${ref} || { echo 'check: fetch the base in the remote clone first' >&2; exit 1; }
if test -s "$work/changes"; then git apply --whitespace=nowarn --index "$work/changes"; fi
bun install --frozen-lockfile
EXOCORTEX_CHECK_REMOTE=ssh bun run check --local ${args.map(quote).join(" ")}`;
  console.log(`check: ${host} at ${ref.slice(0, 8)} + ${patch.length} bytes`);
  const proc = Bun.spawn(["ssh", "-T", "-oBatchMode=yes", "-oForwardAgent=no", "-oClearAllForwardings=yes", "--", host, "sh -c " + quote(command)], {
    stdin: patch.length ? patch : "ignore", stdout: "inherit", stderr: "inherit",
  });
  const status = await proc.exited;
  if (status === 0 && before !== checkInputs(root)) throw new Error("checkout changed during the SSH check");
  return status;
}
