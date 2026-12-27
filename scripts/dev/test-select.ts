#!/usr/bin/env bun
/**
 * test-select — which test files a change can affect, for `bun run check --changed`.
 *
 * Usage:
 *   bun scripts/dev/test-select.ts [--base REF | --commit SHA] [--explain FILE] [--json]
 *
 * A test file is picked when the change touches it or anything it reaches:
 * - its imports, static and dynamic (Bun's own scan, so type-only imports,
 *   which never run, don't count), through relative paths and the
 *   @exocortex/* workspace packages;
 * - files it names in a string, like a daemon or TUI entry point it spawns
 *   ("daemon/src/main.ts", join(import.meta.dir, "bash-runner.ts")) or a
 *   prompt it reads ("browse.hint.md", "../../docs/README.md"), and from there
 *   their imports too;
 * - a data file in a directory it names ("text" for tools/text/*.md).
 *
 * It picks every test, and says why, when it can't tell: no diff base, a
 * package, lock, bunfig or tsconfig file, the test setup (test/), check.ts or
 * this file, a non-test file deleted or renamed inside a package, or a file
 * there that is neither code nor named by any code. Files outside the
 * packages that no code names (docs, clients, external tools) pick nothing.
 *
 * The default base is where this branch left origin/main, plus uncommitted
 * and untracked files. --commit SHA selects for that one commit (graph as of
 * that commit), for replaying history.
 */

import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
export const SUITES = ["shared", "daemon", "tui"] as const;
export type Suite = (typeof SUITES)[number];

export interface Change { status: string; path: string; from?: string; previous?: string }
export interface Selection {
  /** Why every test runs; undefined when the selection below applies. */
  all?: string;
  /** Test files per suite, relative to the suite directory. */
  suites: Record<Suite, string[]>;
  /** Packages whose typecheck the change can affect (all three when `all` is set). */
  typecheck: Suite[];
  /** For the report: what picked the tests. */
  why: string[];
}

// ── Reading a tree ────────────────────────────────────────────────

/** All tracked (and, for the working tree, untracked) files with a way to read them. */
export interface Tree { files: string[]; read(path: string): string; scanCache?: string }

function git(args: string[], input?: string): string {
  const run = Bun.spawnSync(["git", ...args], { cwd: ROOT, stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString().trim()}`);
  return run.stdout.toString();
}

export function workingTree(scanCache?: string): Tree {
  const files = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").filter(Boolean);
  return { files, scanCache, read: path => { try { return readFileSync(join(ROOT, path), "utf8"); } catch { return ""; } } };
}

/** The tree of a commit; source files read in one `git cat-file --batch`. */
export function commitTree(sha: string): Tree {
  const files = git(["ls-tree", "-r", "-z", "--name-only", sha]).split("\0").filter(Boolean);
  // Import resolution needs the workspace exports from this revision too.
  const manifests = new Set(SUITES.map(suite => `${suite}/package.json`));
  const contents = sourcesAt(sha, files.filter(file => isScanned(file) || manifests.has(file)));
  return { files, read: path => contents.get(path) ?? "" };
}

function sourcesAt(sha: string, wanted: string[]): Map<string, string> {
  if (!wanted.length) return new Map();
  const result = Bun.spawnSync(["git", "cat-file", "--batch"], {
    cwd: ROOT, stdin: Buffer.from(wanted.map(f => `${sha}:${f}`).join("\n") + "\n"), stdout: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(`could not read files at ${sha}`);
  const out = result.stdout;
  const contents = new Map<string, string>();
  let offset = 0;
  for (const file of wanted) {
    const headerEnd = out.indexOf(10, offset);
    const header = out.subarray(offset, headerEnd).toString().match(/^[0-9a-f]+ blob (\d+)$/);
    if (!header) throw new Error(`couldn't read ${file} at ${sha}`);
    const size = Number(header[1]);
    if (headerEnd + 1 + size >= out.length) throw new Error(`short read of ${file} at ${sha}`);
    contents.set(file, out.subarray(headerEnd + 1, headerEnd + 1 + size).toString("utf8"));
    offset = headerEnd + 1 + size + 1;
  }
  return contents;
}

// ── The graph ─────────────────────────────────────────────────────

const CODE = /\.(?:[cm]?[jt]sx?)$/;
const TEST = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const isScanned = (path: string) => CODE.test(path) && !path.includes("node_modules/");
const inPackage = (path: string) => SUITES.some(suite => path.startsWith(`${suite}/`));

export interface Graph {
  files: Set<string>;
  dirs: Set<string>;
  /** Files each code file reaches directly: imports and named files. */
  edges: Map<string, Set<string>>;
  /** Code that names a source file by path and can observe its raw text. */
  namedBy: Map<string, Set<string>>;
  /** Directories each code file names. */
  dirEdges: Map<string, Set<string>>;
  /** Code in shared/, daemon/ or tui/ whose imports couldn't be read. */
  unparsed: string[];
}

/** "@exocortex/shared/paths" → shared/src/paths.ts, from each workspace package's exports. */
function packageExports(tree: Tree): Map<string, string> {
  const map = new Map<string, string>();
  for (const suite of SUITES) {
    let pkg: { name?: string; exports?: Record<string, string> };
    try { pkg = JSON.parse(tree.read(`${suite}/package.json`)); } catch { continue; }
    if (!pkg.name) continue;
    for (const [key, target] of Object.entries(pkg.exports ?? {})) {
      if (typeof target !== "string") continue;
      map.set(posix.join(pkg.name, key), posix.join(suite, target));
    }
  }
  return map;
}

const EXTENSIONS = ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.tsx"];

function resolveImport(from: string, spec: string, files: Set<string>, exports: Map<string, string>): string | undefined {
  let base: string;
  if (spec.startsWith(".")) base = posix.join(posix.dirname(from), spec);
  else if (exports.has(spec)) return exports.get(spec);
  else return undefined;
  for (const ext of EXTENSIONS) if (files.has(base + ext)) return base + ext;
  if (base.endsWith(".js") && files.has(base.slice(0, -3) + ".ts")) return base.slice(0, -3) + ".ts";
  return undefined;
}

/** Strings in the source that look like a path: no spaces, the part after a template's last ${…}, without ./ ../ or /. */
function pathStrings(source: string): string[] {
  const found = new Set<string>();
  for (const match of source.matchAll(/(["'`])([^"'`\s\\]{1,200})\1/g)) {
    let text = match[2];
    const brace = text.lastIndexOf("}");
    if (brace >= 0) text = text.slice(brace + 1);
    text = text.replace(/^(?:\.{1,2}\/)+/, "").replace(/^\/+/, "").replace(/\/+$/, "");
    if (text && !text.startsWith("$")) found.add(text);
  }
  return [...found];
}

/** Every trailing piece of a path: a/b/c.md → c.md, b/c.md, a/b/c.md. */
function suffixes(path: string): string[] {
  const parts = path.split("/");
  return parts.map((_, i) => parts.slice(i).join("/"));
}

interface Scan { digest: string; targets: string[]; names: string[]; directories: string[] }
const digest = (text: string) => Bun.CryptoHasher.hash("sha256", text, "hex");

/** A path can resolve differently when *another* file is added or removed.
 * Invalidate all scans on changes to the namespace, exports or scanner. Cache
 * only paths and content digests. Every invocation still reads each file. */
function scanCache(path: string, files: string[], exports: Map<string, string>) {
  const key = digest(JSON.stringify([Bun.revision, readFileSync(import.meta.path, "utf8"), files, [...exports]]));
  let scans = new Map<string, Scan>();
  try {
    const raw = readFileSync(path, "utf8"), json = raw.slice(64);
    if (digest(key + json) === raw.slice(0, 64)) scans = new Map(JSON.parse(json));
  } catch { /* absent or incomplete: scan normally */ }
  let dirty = false;
  return {
    get: (file: string) => scans.get(file),
    set(file: string, scan: Scan) { dirty = true; scans.set(file, scan); },
    save() {
      if (!dirty) return;
      const temp = path + "." + process.pid;
      try {
        const json = JSON.stringify([...scans]);
        writeFileSync(temp, digest(key + json) + json);
        renameSync(temp, path);
      } catch { try { rmSync(temp, { force: true }); } catch {} }
    },
  };
}

export function buildGraph(tree: Tree): Graph {
  const files = new Set(tree.files);
  const dirs = new Set<string>();
  for (const file of files) for (let d = posix.dirname(file); d !== "."; d = posix.dirname(d)) dirs.add(d);
  // Path suffix → the files and directories it can name.
  const bySuffix = new Map<string, string[]>();
  const dirsBySuffix = new Map<string, string[]>();
  for (const file of files) for (const s of suffixes(file)) bySuffix.set(s, [...(bySuffix.get(s) ?? []), file]);
  for (const dir of dirs) for (const s of suffixes(dir)) dirsBySuffix.set(s, [...(dirsBySuffix.get(s) ?? []), dir]);

  const exports = packageExports(tree);
  const cache = tree.scanCache ? scanCache(tree.scanCache, tree.files, exports) : undefined;
  const transpilers = { ts: new Bun.Transpiler({ loader: "ts" }), tsx: new Bun.Transpiler({ loader: "tsx" }), js: new Bun.Transpiler({ loader: "js" }), jsx: new Bun.Transpiler({ loader: "jsx" }) };
  const unparsed: string[] = [];
  const edges = new Map<string, Set<string>>();
  const namedBy = new Map<string, Set<string>>();
  const dirEdges = new Map<string, Set<string>>();
  function scan(file: string, source: string, hash: string): Scan {
    const out = new Set<string>();
    const names = new Set<string>();
    const outDirs = new Set<string>();
    let imports: { path: string }[] = [];
    const ext = /\.([cm]?)([jt]sx?)$/.exec(file)![2] as keyof typeof transpilers;
    // The scan rejects a #! line.
    try { imports = transpilers[ext].scanImports(source.replace(/^#!.*/, "")); } catch { if (inPackage(file)) unparsed.push(file); }
    for (const { path } of imports) {
      const target = resolveImport(file, path, files, exports);
      if (target) out.add(target);
    }
    // A test may discover sibling entry points by suffix instead of
    // importing them, as worker-modules.test.ts does with "-worker.ts".
    const listings = /\breaddirSync\(\s*import\.meta\.dir\s*\)\s*\.filter\([^;]*/g;
    for (const [listing] of source.matchAll(listings)) {
      for (const [, suffix] of listing.matchAll(/\.endsWith\(\s*["'`]([.\w-]+)["'`]\s*\)/g)) {
        for (const target of files) {
          if (target !== file && target.endsWith(suffix) && posix.dirname(target) === posix.dirname(file)) {
            out.add(target);
            names.add(target);
          }
        }
      }
    }
    const pkg = file.split("/")[0];
    for (const text of pathStrings(source)) {
      // A name that fits several files means the ones in this file's own package if any fit
      // ("src/main.ts" in the daemon is the daemon's).
      let targets = bySuffix.get(text) ?? [];
      if (targets.length > 1 && targets.some(t => t.startsWith(`${pkg}/`))) targets = targets.filter(t => t.startsWith(`${pkg}/`));
      // Code named by its bare file name is beside this file (join(import.meta.dir, "x.ts")); elsewhere
      // a bare "index.ts" is only a name. Data files ("system.base.md") can be anywhere.
      if (!text.includes("/")) targets = targets.filter(t => !CODE.test(t) || posix.dirname(t) === posix.dirname(file));
      for (const target of targets) if (target !== file) {
        out.add(target);
        names.add(target);
      }
      // A bare word names a directory only beside this file ("text" for ./text/).
      const named = dirsBySuffix.get(text) ?? [];
      for (const dir of named) if (text.includes("/") || posix.dirname(dir) === posix.dirname(file)) outDirs.add(dir);
    }
    return { digest: hash, targets: [...out], names: [...names], directories: [...outDirs] };
  }

  for (const file of files) {
    if (!isScanned(file)) continue;
    const source = tree.read(file);
    const hash = cache ? digest(source) : "";
    let row = cache?.get(file);
    if (!row || row.digest !== hash) {
      row = scan(file, source, hash);
      cache?.set(file, row);
    }
    edges.set(file, new Set(row.targets));
    dirEdges.set(file, new Set(row.directories));
    for (const target of row.names) {
      const readers = namedBy.get(target) ?? new Set<string>();
      readers.add(file);
      namedBy.set(target, readers);
    }
  }
  if (!unparsed.length) cache?.save();
  return { files, dirs, edges, namedBy, dirEdges, unparsed };
}

/** Everything a file reaches, itself included: for checking the graph against coverage. */
export function reach(graph: Graph, file: string): Set<string> {
  const seen = new Set([file]);
  const queue = [file];
  while (queue.length) for (const next of graph.edges.get(queue.pop()!) ?? []) if (!seen.has(next)) { seen.add(next); queue.push(next); }
  return seen;
}

// ── Selection ─────────────────────────────────────────────────────

const RUN_ALL: [RegExp, string][] = [
  [/(^|\/)(package\.json|bun\.lockb?|bunfig\.toml|tsconfig[^/]*\.json)$/, "a package, lock, bunfig or tsconfig file changed"],
  [/^test\/(?!timings\/)/, "the test setup (test/) changed"],
  [/^scripts\/dev\/((check|check-coordination|check-output|check-ssh|test-select)\.ts|check-fleet\.(ts|sh))$/, "check runner or test selector changed"],
];
const NO_TESTS = [/^test\/timings\//];

function canCompare(change: Change): boolean {
  return change.status === "M" && inPackage(change.path) && change.path.endsWith(".ts")
    && !/\.(?:test|spec|cases)\.ts$/.test(change.path) && !change.path.includes("\n");
}

/** Match Bun's emitted JavaScript. Keep explicit source readers, changed
 * tests and typechecks. Unknown or unparseable input runs as usual. */
function sameJavaScript(change: Change, tree: Tree): boolean {
  if (change.previous === undefined || !canCompare(change)) return false;
  try {
    const ts = new Bun.Transpiler({ loader: "ts", target: "bun" });
    const source = tree.read(change.path);
    return !!source && ts.transformSync(change.previous) === ts.transformSync(source);
  } catch { return false; }
}

export function select(changes: Change[], tree: Tree, explain?: string): Selection {
  const why: string[] = [];
  const empty = (): Record<Suite, string[]> => ({ shared: [], daemon: [], tui: [] });
  const removedTests = new Set<string>();
  for (const change of changes) {
    const gone = change.status.startsWith("D") ? change.path : change.status.startsWith("R") ? change.from : undefined;
    for (const path of gone && gone !== change.path ? [change.path, gone] : [change.path]) {
      for (const [pattern, reason] of RUN_ALL) if (pattern.test(path)) return { all: `${reason}: ${path}`, suites: empty(), typecheck: [...SUITES], why };
    }
    if (gone && inPackage(gone)) {
      if (!TEST.test(gone)) return { all: `a file was deleted or renamed: ${gone}`, suites: empty(), typecheck: [...SUITES], why };
      removedTests.add(gone);
    }
  }

  // A staged rename can leave a replacement untracked at the old path.
  for (const change of changes) if (!change.status.startsWith("D")) removedTests.delete(change.path);
  if (removedTests.size) {
    // Keep each old name for resolution, even after git add removes it
    // from ls-files. Importers, literal readers and directory listings must
    // still run, but the old entry point itself no longer exists.
    const current = tree;
    tree = {
      ...current, files: [...new Set([...current.files, ...removedTests])],
      read: file => removedTests.has(file) ? "" : current.read(file),
    };
  }
  const graph = buildGraph(tree);
  if (graph.unparsed.length) return { all: `couldn't read the imports of ${graph.unparsed[0]}`, suites: empty(), typecheck: [...SUITES], why };
  // Reverse edges: who reaches each file, and who names each directory.
  const reachedBy = new Map<string, string[]>();
  for (const [from, targets] of graph.edges) for (const to of targets) reachedBy.set(to, [...(reachedBy.get(to) ?? []), from]);
  const dirNamedBy = new Map<string, string[]>();
  for (const [from, dirs] of graph.dirEdges) for (const dir of dirs) dirNamedBy.set(dir, [...(dirNamedBy.get(dir) ?? []), from]);

  const start = new Set(removedTests);
  for (const path of removedTests) {
    for (let d = posix.dirname(path); d !== "."; d = posix.dirname(d)) for (const f of dirNamedBy.get(d) ?? []) start.add(f);
  }
  let erased = 0;
  for (const change of changes) {
    const path = change.path;
    if (NO_TESTS.some(pattern => pattern.test(path))) continue;
    const code = graph.edges.has(path);
    if (code && !sameJavaScript(change, tree)) { start.add(path); continue; }
    // Raw source readers (including directory scans) still see a type edit.
    // Leave every edge in the graph so other runtime edits can still travel
    // through this very module, e.g. via a re-export.
    if (code) erased++;
    const namers = new Set((code ? graph.namedBy : reachedBy).get(path) ?? []);
    for (let d = posix.dirname(path); d !== "."; d = posix.dirname(d)) for (const f of dirNamedBy.get(d) ?? []) namers.add(f);
    if (namers.size) { for (const f of namers) start.add(f); continue; }
    if (!code && inPackage(path) && !TEST.test(path)) return { all: `no code names ${path}`, suites: empty(), typecheck: [...SUITES], why };
  }

  // Each affected file and the file through which the change reached it.
  const via = new Map<string, string | null>([...start].map(file => [file, null]));
  const queue = [...start];
  while (queue.length) {
    const file = queue.shift()!;
    for (const from of reachedBy.get(file) ?? []) if (!via.has(from)) { via.set(from, file); queue.push(from); }
  }
  const affected = new Set(via.keys());
  if (explain) {
    const chain: string[] = [];
    for (let f: string | null | undefined = explain; f; f = via.get(f)) chain.push(f);
    why.push(via.has(explain) ? `${explain} is reached by: ${chain.join(" <- ")}` : `${explain} is not reached`);
  }
  const suites = empty();
  for (const file of affected) {
    if (!TEST.test(file) || removedTests.has(file)) continue;
    const suite = SUITES.find(s => file.startsWith(`${s}/`));
    if (suite) suites[suite].push(file.slice(suite.length + 1));
  }
  for (const suite of SUITES) suites[suite].sort();
  // tsc follows imports, type-only ones too: a package is checked when its own
  // code changed or code in a package it imports from did.
  const paths = [...changes.map(change => change.path), ...removedTests];
  const changedPackages = new Set(paths.filter(path => CODE.test(path)).map(path => SUITES.find(s => path.startsWith(`${s}/`))).filter(Boolean));
  const typecheck = SUITES.filter(pkg => changedPackages.has(pkg) || [...changedPackages].some(other => importsFrom(tree, pkg, other!)));
  if (erased) why.push(`${erased} with unchanged JavaScript`);
  why.push(`${changes.length} changed file${changes.length === 1 ? " reaches" : "s reach"} ${SUITES.map(s => `${suites[s].length} ${s}`).join(", ")} test files`);
  return { suites, typecheck, why };
}

/** Whether code in package `pkg` imports anything from package `other` ("../../tui/src/…", "@exocortex/shared/…"). */
function importsFrom(tree: Tree, pkg: Suite, other: Suite): boolean {
  if (pkg === other) return true;
  const pattern = new RegExp(`(?:from|import\\(|require\\()\\s*["'](?:(?:\\.\\./)+${other}/|@exocortex/${other}\\b|exocortex-${other}\\b)`);
  return tree.files.some(file => file.startsWith(`${pkg}/`) && isScanned(file) && pattern.test(tree.read(file)));
}

// ── Changes ───────────────────────────────────────────────────────

function parseNameStatus(text: string): Change[] {
  const fields = text.split("\0").filter(Boolean);
  const changes: Change[] = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i++];
    if (status.startsWith("R") || status.startsWith("C")) changes.push({ status, from: fields[i++], path: fields[i++] });
    else changes.push({ status, path: fields[i++] });
  }
  return changes;
}

function includePrevious(changes: Change[], ref: string): Change[] {
  if (changes.some(change => RUN_ALL.some(([pattern]) => pattern.test(change.path)))) return changes;
  const wanted = changes.filter(canCompare);
  try {
    const previous = sourcesAt(ref, wanted.map(c => c.path));
    for (const change of wanted) change.previous = previous.get(change.path);
  } catch { /* Missing base contents: run the full reverse closure. */ }
  return changes;
}

/** Changes since BASE (default: where HEAD left origin/main) in the working tree, untracked files included. */
export function workingChanges(base?: string): Change[] {
  const ref = base ?? git(["merge-base", "HEAD", "origin/main"]).trim();
  const changes = parseNameStatus(git(["diff", "--name-status", "-z", "-M", ref]));
  for (const path of git(["ls-files", "-z", "--others", "--exclude-standard"]).split("\0").filter(Boolean)) changes.push({ status: "A", path });
  return includePrevious(changes, ref);
}

export function commitChanges(sha: string): Change[] {
  return includePrevious(parseNameStatus(git(["diff-tree", "--no-commit-id", "--name-status", "-z", "-r", "-M", `${sha}^`, sha])), `${sha}^`);
}

// ── CLI ───────────────────────────────────────────────────────────

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const sha = flag("--commit");
  const explain = flag("--explain");
  const selection = sha ? select(commitChanges(sha), commitTree(sha), explain) : select(workingChanges(flag("--base")), workingTree(), explain);
  if (args.includes("--json")) console.log(JSON.stringify(selection));
  else if (selection.all) console.log(`all tests: ${selection.all}`);
  else {
    console.log(selection.why.join("\n"));
    for (const suite of SUITES) for (const file of selection.suites[suite]) console.log(`  ${suite}/${file}`);
  }
}

