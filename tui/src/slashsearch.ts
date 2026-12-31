/**
 * Slash command search shared by the autocomplete popup, prompt highlighting,
 * and submission.
 *
 * Words are case-insensitive exact substrings matched anywhere in a command or
 * argument name, and later words search nested arguments, so "/model opus"
 * finds "/model anthropic claude-opus-5-5". Submission expands such shorthands
 * to the first ranked completion, the popup's first row (findSlashShorthands).
 */

import type { RenderState } from "./state";
import { commandList, getCommandArgs, type CompletionItem } from "./commands";
import { modelOptionItems, parseModelCommand } from "./commands/model";
import { macroList, getMacroArgs, isBuiltInMacroName, macroEnvironmentForState } from "./macros";
import { INLINE_COMMANDS, getInlineCommandArgs } from "./inlineeffort";
import { slashWordFrom, wordFrom, type WordPosition } from "./commandwords";
import { queueTargetMatcher, queueTargetCompletionItems, type QueueTargetAtMatch } from "./queuetargets";

// ── Types ───────────────────────────────────────────────────────────

/** Half-open character range into a completion's display name. */
export interface MatchRange {
  start: number;
  end: number;
}

/** A ranked slash completion; `matchRanges` mark the matched text in `name`. */
export interface SlashCompletion extends CompletionItem {
  matchRanges?: readonly MatchRange[];
  /**
   * Spellings of each path segment from the first `exact` one on; submission
   * expands to this completion only when every one was typed as a whole word.
   */
  exactForms?: readonly (readonly string[])[];
  /** Description colour; dim by default (/macro uses red for its error row). */
  descColor?: string;
}

/** A typed shorthand that submission expands, e.g. "/model opus". */
export interface SlashShorthand {
  start: number;
  end: number;
  replacement: string;
}

type ArgRegistry = Record<string, CompletionItem[]>;

/** Nested argument completions available below a slash root, keyed by "/root arg …". */
type ArgRegistryFor = (rootName: string, typedArgs?: string) => ArgRegistry;

interface PathMatch {
  /** Sum of word match qualities; lower is better. */
  score: number;
  /** Matched word ranges in the space-joined segment text. */
  ranges: MatchRange[];
}

interface RankedCompletion {
  completion: SlashCompletion;
  depth: number;
  score: number;
}

// ── Query parsing ───────────────────────────────────────────────────

export function completionInsertText(item: CompletionItem): string {
  return item.insertText ?? item.name;
}

/** A command or modifier may be followed by an entire pasted message.
 * Read only as far as the longest candidate, resuming for a longer one. */
class SlashQuery {
  private readonly scan = /\S+/g;
  readonly words: string[] = [];
  readonly trailingSpace: boolean;
  phrase = "";
  complete = false;

  constructor(private readonly text: string) {
    this.trailingSpace = /\s$/.test(text);
  }

  fits(length: number): boolean {
    while (!this.complete && this.phrase.length <= length) {
      const word = this.scan.exec(this.text);
      if (!word) {
        if (this.trailingSpace && this.words.length) this.phrase += " ";
        this.complete = true;
        break;
      }
      const lower = word[0].toLowerCase();
      this.phrase += (this.words.length ? " " : "") + lower;
      this.words.push(lower);
    }
    return this.complete && this.phrase.length <= length;
  }
}

// ── Path matching ───────────────────────────────────────────────────

/** Lowercased strings a segment can match: its name, insert text, and aliases. */
function segmentForms(item: CompletionItem, isRoot: boolean): string[] {
  // Root names match without their slash so "/del" can find "/model".
  const normalize = (form: string) => (isRoot ? form.slice(1) : form).toLowerCase();
  const forms = [normalize(item.name)];
  if (item.insertText) forms.push(normalize(item.insertText));
  // A /queue target includes its display name among its aliases.
  if (item.aliases) for (const alias of item.aliases) {
    if (alias !== item.name) forms.push(normalize(alias));
  }
  return forms;
}

/** 0 = the whole segment, 1 = starts the segment, 2 = starts after punctuation or a space, 3 = mid-word. */
function wordMatchQuality(text: string, at: number, end: number, segmentStart: number, segmentEnd: number): number {
  if (at === segmentStart) return end === segmentEnd ? 0 : 1;
  return /[\p{L}\p{N}]/u.test(text[at - 1]) ? 3 : 2;
}

/** In the final segment every remaining word must be consecutive. Find
 * the first complete phrase without recursing once per word of a title. */
function matchPhrase(text: string, start: number, query: SlashQuery, from: number): PathMatch | null {
  const { words, trailingSpace } = query;
  const phrase = from === 0 ? query.phrase
    : from === words.length - 1 && !trailingSpace ? words[from]
    : words.slice(from).join(" ") + (trailingSpace ? " " : "");
  let at = text.indexOf(phrase, start);
  if (at < 0 || (trailingSpace && at + phrase.length === text.length)) return null;
  let score = 0;
  const ranges: MatchRange[] = [];
  for (let i = from; i < words.length; i++) {
    const end = at + words[i].length;
    score += wordMatchQuality(text, at, end, start, text.length);
    ranges.push({ start: at, end });
    at = end + 1;
  }
  return { score, ranges };
}

/**
 * Match query words against a completion path (lowercased segments).
 *
 * Each word is an exact substring. A later word either continues the previous
 * one after a single space (multi-word names such as conversation titles) or
 * starts in a later segment, so "opus" can skip the provider segment and land
 * in "claude-opus-5-5". The final word must land in the final segment, or with
 * a trailing space be followed by a space that leads into it.
 */
function matchCompletionPath(
  segments: readonly string[],
  query: SlashQuery,
  firstWordSegment?: number,
): PathMatch | null {
  const { words, trailingSpace } = query;
  if (words.length === 0) return null;

  const text = segments.join(" ");
  const starts: number[] = [];
  let offset = 0;
  for (const segment of segments) {
    starts.push(offset);
    offset += segment.length + 1;
  }
  const segmentAt = (index: number): number => {
    let segment = 0;
    while (segment + 1 < starts.length && starts[segment + 1] <= index) segment++;
    return segment;
  };
  const lastSegment = segments.length - 1;
  const ranges: MatchRange[] = [];

  const search = (wordIndex: number, prevEnd: number, prevSegment: number): number | null => {
    const word = words[wordIndex];
    for (let at = text.indexOf(word, prevEnd); at >= 0; at = text.indexOf(word, at + 1)) {
      const segment = segmentAt(at);
      if (wordIndex === 0) {
        if (firstWordSegment !== undefined && segment !== firstWordSegment) continue;
      } else if (segment <= prevSegment && !(at === prevEnd + 1 && text[prevEnd] === " ")) {
        continue;
      }

      if (segment === lastSegment) {
        const tail = matchPhrase(text, starts[lastSegment], query, wordIndex);
        if (!tail) return null;
        for (let i = 0; i < tail.ranges.length; i++) ranges[wordIndex + i] = tail.ranges[i];
        return tail.score;
      }

      const end = at + word.length;
      const quality = wordMatchQuality(text, at, end, starts[segment], starts[segment] + segments[segment].length);
      if (wordIndex === words.length - 1) {
        if (!trailingSpace || text[end] !== " " || end + 1 >= text.length || segmentAt(end + 1) !== lastSegment) continue;
        ranges[wordIndex] = { start: at, end };
        return quality;
      }

      const rest = search(wordIndex + 1, end, segment);
      if (rest !== null) {
        ranges[wordIndex] = { start: at, end };
        return quality + rest;
      }
    }
    return null;
  };

  const score = search(0, 0, 0);
  return score === null ? null : { score, ranges };
}

/** Best match across the final segment's name, insert text, and aliases; ranges always come from the name. */
function matchPath(
  path: readonly CompletionItem[],
  query: SlashQuery,
  includesRoot: boolean,
): PathMatch | null {
  const lastForms = segmentForms(path[path.length - 1], includesRoot && path.length === 1);
  if (!query.complete) {
    // Words match in order, separated by at least one space even when
    // skipping segments. Only the final segment can match by alias.
    let length = 0;
    for (const form of lastForms) length = Math.max(length, form.length);
    for (let i = 0; i < path.length - 1; i++) length += path[i].name.toLowerCase().length + 1;
    if (!query.fits(length)) return null;
  }
  const lastWord = query.words[query.words.length - 1];
  // Reject impossible matches before constructing parent segments. A
  // single-word leaf already checks the same substring in matchPhrase.
  const leaf = path.length === 1;
  if (!leaf && !query.trailingSpace && !lastForms.some(form => form.includes(lastWord))) return null;
  const parents = leaf ? [] : path.slice(0, -1).map((item, i) => segmentForms(item, includesRoot && i === 0)[0]);

  let best: PathMatch | null = null;
  let nameRanges: MatchRange[] = [];
  for (let i = 0; i < lastForms.length; i++) {
    if (i > 0 && lastForms[i] === lastForms[0]) continue;
    if ((!leaf || query.words.length > 1) && !query.trailingSpace && !lastForms[i].includes(lastWord)) continue;
    const match = leaf
      ? matchPhrase(lastForms[i], 0, query, 0)
      : matchCompletionPath([...parents, lastForms[i]], query, includesRoot ? 0 : undefined);
    if (!match) continue;
    if (i === 0) nameRanges = match.ranges;
    if (!best || match.score < best.score) best = match;
  }
  return best && { score: best.score, ranges: nameRanges };
}

// ── Ranked search ───────────────────────────────────────────────────

/** Depth-first walk of every completion path below `key`. */
function* completionPaths(
  registry: ArgRegistry,
  key: string,
  parents: readonly CompletionItem[],
): Generator<CompletionItem[]> {
  for (const item of registry[key] ?? []) {
    const path = [...parents, item];
    yield path;
    yield* completionPaths(registry, `${key} ${item.name}`, path);
  }
}

/** One popup row for a path; the insert text always spells out the full slash input. */
function pathCompletion(
  path: readonly CompletionItem[],
  typedPrefix = "",
  textRanges: readonly MatchRange[] = [],
  belowExact = false,
): SlashCompletion {
  const last = path[path.length - 1];
  // Most paths insert exactly the name. Build it once, without a
  // temporary array for each root and argument pair.
  let name = path[0].name;
  let custom = path[0].insertText !== undefined;
  for (let i = 1; i < path.length; i++) {
    name += " " + path[i].name;
    custom ||= path[i].insertText !== undefined;
  }
  const completion: SlashCompletion = path.length === 1 && !typedPrefix
    ? { ...last }
    : {
      name,
      desc: last.desc,
      ...(last.colorSwatches ? { colorSwatches: last.colorSwatches } : {}),
      insertText: typedPrefix + (custom ? path.map(completionInsertText).join(" ") : name),
    };
  // Only root segments need the ranges shifted past their slash.
  if (textRanges.length > 0 && name.toLowerCase().length === name.length) {
    completion.matchRanges = name.startsWith("/")
      ? textRanges.map(range => ({ start: range.start + 1, end: range.end + 1 }))
      : textRanges;
  }
  const firstExact = belowExact ? 0 : path.findIndex(item => item.exact);
  if (firstExact !== -1) {
    completion.exactForms = path.slice(firstExact).map(item =>
      [item.name, ...(item.insertText ? [item.insertText] : []), ...(item.aliases ?? [])].map(form => form.toLowerCase()));
  }
  return completion;
}

/** Whether submission may expand `typed` into `completion`: its destructive segments are typed out. */
function typedOut(completion: SlashCompletion, typed: string): boolean {
  if (!completion.exactForms) return true;
  const words = new Set(typed.toLowerCase().split(/\s+/).filter(Boolean));
  return completion.exactForms.every(forms => forms.some(form => words.has(form)));
}

/** Shallow paths first, then stronger matches; ties keep registry order. */
function compareRank(a: RankedCompletion, b: RankedCompletion): number {
  return a.depth - b.depth || a.score - b.score;
}

function addMatch(
  ranked: RankedCompletion[],
  path: readonly CompletionItem[],
  match: PathMatch | null,
  typedPrefix?: string,
  belowExact = false,
): void {
  if (match) ranked.push({ completion: pathCompletion(path, typedPrefix, match.ranges, belowExact), depth: path.length, score: match.score });
}

/** One word matched the root. All remaining words must match the
 * argument as one phrase, even for thousands of /queue targets. */
function addFlatArgs(ranked: RankedCompletion[], root: CompletionItem, form: string, items: CompletionItem[], rootWord: string, tail: SlashQuery): void {
  const start = form.indexOf(rootWord);
  const end = start + rootWord.length;
  const score = wordMatchQuality(form, start, end, 0, form.length);
  for (const item of items) {
    const match = matchPath([item], tail, false);
    if (!match) continue;
    // An alias-only match has no ranges on the displayed path.
    if (match.ranges.length) {
      for (const range of match.ranges) {
        range.start += form.length + 1;
        range.end += form.length + 1;
      }
      match.ranges.unshift({ start, end });
    }
    match.score += score;
    addMatch(ranked, [root, item], match);
  }
}

/** Whether a spelled-out key such as "/chrono cancel" passes through a destructive argument. */
function keyBelowExact(registry: ArgRegistry, key: string): boolean {
  const words = key.split(" ");
  for (let i = 1; i < words.length; i++) {
    const parent = words.slice(0, i).join(" ");
    if (registry[parent]?.some(item => item.exact && item.name === words[i])) return true;
  }
  return false;
}

/**
 * Search below the deepest registry key the input spells out exactly, e.g.
 * "/model " or "/model openai ". Returns null when no key is spelled out.
 */
function searchAnchoredArgs(raw: string, registry: ArgRegistry): RankedCompletion[] | null {
  const keys = Object.keys(registry).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (raw.slice(0, key.length).toLowerCase() !== key.toLowerCase() || !/\s/.test(raw[key.length] ?? "")) continue;
    if (!registry[key]?.length) return [];
    const rest = raw.slice(key.length).trimStart();
    const typedPrefix = raw.slice(0, raw.length - rest.length);
    const belowExact = keyBelowExact(registry, key);
    if (!rest) {
      return (registry[key] ?? []).map(item => ({ completion: pathCompletion([item], typedPrefix, [], belowExact), depth: 1, score: 0 }));
    }
    const query = new SlashQuery(rest);
    // Flat registries such as /queue can have thousands of leaf names.
    const paths = keys.length === 1 ? registry[key].map(item => [item]) : completionPaths(registry, key, []);
    const ranked: RankedCompletion[] = [];
    for (const path of paths) addMatch(ranked, path, matchPath(path, query, false), typedPrefix, belowExact);
    return ranked.sort(compareRank);
  }
  return null;
}

/** A fully typed command path anchors the search; otherwise roots are searched by substring. */
function searchSlashCompletions(raw: string, roots: readonly CompletionItem[], argsFor: ArgRegistryFor): SlashCompletion[] {
  if (!raw.startsWith("/")) return [];
  if (raw === "/") return [...roots];
  const space = raw.search(/\s/);
  if (space === 1) return [];
  const base = space < 0 ? raw : raw.slice(0, space);
  const typedArgs = space < 0 ? "" : raw.slice(space);
  if (typedArgs) {
    const anchored = searchAnchoredArgs(raw, argsFor(base, typedArgs));
    if (anchored) return anchored.map(ranked => ranked.completion);
  }

  // An absolute path can be followed by an entire pasted paragraph. Only
  // split it into query words once its first word can actually match a root.
  const rootWord = base.slice(1).toLowerCase();
  const hasArgWord = /\S/.test(typedArgs);
  const ranked: RankedCompletion[] = [];
  const query = new SlashQuery(raw.slice(1));
  const tail = new SlashQuery(typedArgs);
  for (const root of roots) {
    const form = segmentForms(root, true)[0];
    if (!form.includes(rootWord)) continue;
    const path = [root];
    addMatch(ranked, path, matchPath(path, query, true));
    // A lone trailing space can reach the next segment only at the
    // root's end. Otherwise filter /queue targets by the same typed
    // phrase as an exact root, even for a shorthand such as /que.
    if (!typedArgs || (!hasArgWord && !form.endsWith(rootWord))) continue;
    const registry = argsFor(root.name, typedArgs);
    if (hasArgWord && !form.includes(" ") && Object.keys(registry).length === 1) {
      addFlatArgs(ranked, root, form, registry[root.name] ?? [], rootWord, tail);
    } else {
      for (const nested of completionPaths(registry, root.name, path)) addMatch(ranked, nested, matchPath(nested, query, true));
    }
  }
  return ranked.sort(compareRank).map(ranked => ranked.completion);
}

function queuePhraseFilter(text: string) {
  if (!/\S/.test(text)) return undefined;
  const query = new SlashQuery(text);
  return (form: string) => {
    const lower = form.toLowerCase();
    return query.fits(lower.length) && lower.includes(query.phrase);
  };
}

/** Merge macro arguments with one command registry; macros are discovered at most once per search. */
function slashArgRegistry(
  state: RenderState,
  commandArgs: (state: RenderState, commandName: string) => ArgRegistry,
): ArgRegistryFor {
  let macroArgs: ArgRegistry | undefined;
  return (rootName, typedArgs) => {
    // /queue targets are one segment. Within a segment the matcher
    // requires consecutive words separated by exactly one space. Avoid
    // building thousands of popup entries while typing the message.
    if (rootName === "/queue" && typedArgs) {
      return { "/queue": queueTargetCompletionItems(state, queuePhraseFilter(typedArgs)) };
    }
    // Only built-in macros have nested arguments. Avoid tool discovery for
    // unrelated roots, including file paths and commands such as /model.
    if (!isBuiltInMacroName(rootName.toLowerCase())) return commandArgs(state, rootName);
    macroArgs ??= getMacroArgs(undefined, macroEnvironmentForState(state));
    return { ...macroArgs, ...commandArgs(state, rootName) };
  };
}

// ── Popup completions ───────────────────────────────────────────────

/** Complete only the next option, without adding effort and speed leaves to
 * every catalog entry (which would also make prose match fuzzy options). */
function modelOptionCompletions(state: RenderState, raw: string): SlashCompletion[] | null {
  const root = /^\/mod(?:el?)?(?=\s)/i.exec(raw);
  if (!root) return null;
  let start = raw.length;
  while (start && !/\s/.test(raw[start - 1])) start--;
  const prefix = raw.slice(0, start);
  const parsed = parseModelCommand(state, prefix, root[0].length);
  if (!("selection" in parsed) || /\S/.test(prefix.slice(parsed.end))) return null;
  const partial = raw.slice(start).toLowerCase();
  const insertPrefix = "/model" + prefix.slice(root[0].length);
  return modelOptionItems(state, parsed.selection)
    .filter(item => item.name.startsWith(partial))
    .map(item => pathCompletion([item], insertPrefix, partial ? [{ start: 0, end: partial.length }] : []));
}

/**
 * Completions for a single-line input starting with "/".
 * Commands and macros are shown in a unified list.
 */
export function commandCompletions(state: RenderState, input: string): SlashCompletion[] {
  return modelOptionCompletions(state, input.trimStart())
    ?? searchSlashCompletions(input.trimStart(), [...commandList(), ...macroList()], slashArgRegistry(state, getCommandArgs));
}

/**
 * Completions for a slash token mid-message. Only macros and explicitly
 * registered inline commands are valid here.
 */
export function inlineSlashCompletions(state: RenderState, token: string): SlashCompletion[] {
  return modelOptionCompletions(state, token.trimStart())
    ?? searchSlashCompletions(token.trimStart(), [...macroList(), ...INLINE_COMMANDS], slashArgRegistry(state, getInlineCommandArgs));
}

// ── Shorthand resolution ────────────────────────────────────────────

/** Inline modifiers resolve words up to the prose that follows them. */
const INLINE_ROOT_NAMES = new Set(INLINE_COMMANDS.map(item => item.name).filter(name => name !== "/queue"));

/** A /queue target is followed by free message text that a substring match could swallow. */
function rewritesQueueTarget(replacement: string): boolean {
  return /^\/queue\s/i.test(replacement);
}

export { slashWordFrom, wordFrom, type WordPosition } from "./commandwords";

export interface SlashRoot extends WordPosition {
  /** A matched /queue target is literal, including any slash words inside it. */
  queueTarget?: QueueTargetAtMatch | null;
}

/** Walk the same target boundaries as inline command parsing, before
 * shorthand expansion can turn one conversation's title into another. */
export function slashRoots(state: RenderState, text: string, highlight = false): SlashRoot[] {
  const roots: SlashRoot[] = [];
  let matchTarget: ReturnType<typeof queueTargetMatcher> | undefined;
  for (let root = slashWordFrom(text, 0); root;) {
    // Only highlighting needs the target when no other slash follows.
    const queueTarget = root.word === "/queue" && (highlight || text.includes("/", root.end))
      ? (matchTarget ??= queueTargetMatcher(state, text))(root.end) : undefined;
    roots.push(queueTarget === undefined ? root : { ...root, queueTarget });
    root = slashWordFrom(text, queueTarget?.end ?? root.end);
  }
  return roots;
}

function normalizedCommandKey(text: string): string {
  return text.toLowerCase().split(/\s+/).filter(Boolean).join(" ");
}

/** A single-line prompt starting with "/" sends the popup's first option for the same text. */
function promptCommandShorthand(state: RenderState, text: string, first: WordPosition): SlashShorthand | null {
  if (!first.word.startsWith("/")) return null;
  const line = text.slice(first.start).trimEnd();
  if (line.includes("\n")) return null;
  // Keep abbreviated /model with options from matching /default-model.
  if (first.word !== "/model" && modelOptionCompletions(state, line)) {
    return { start: first.start, end: first.end, replacement: "/model" };
  }
  // Exact /queue arguments are always literal. Building the popup here
  // would search the entire sidebar again just to discard the result.
  if (first.word === "/queue" && line.length > first.word.length) return null;
  // A shorter prefix such as /q also leaves its target literal. Search
  // the whole sidebar only when a target could beat another completion.
  const roots = [...commandList(), ...macroList()];
  const argsFor = slashArgRegistry(state, getCommandArgs);
  let skippedQueue = false;
  const [other] = searchSlashCompletions(line, roots, (root, typedArgs) => {
    if (root !== "/queue") return argsFor(root, typedArgs);
    skippedQueue = true;
    return {};
  });
  if (!other) return null;
  const best = skippedQueue ? searchSlashCompletions(line, roots, argsFor)[0] : other;
  // A destructive argument is never guessed: unless typed out, the text goes as typed.
  if (!best || !typedOut(best, line)) return null;
  const replacement = completionInsertText(best);
  return rewritesQueueTarget(replacement) ? null : { start: first.start, end: first.start + line.length, replacement };
}

/** Null ends the run. A provider alone can still match with another word. */
type InlineSearch = (typed: string) => { replacement?: string } | null;

/** Keep the catalog and the winning replacement for each phrase just for
 * this scan. A pasted transcript can mention the same command many times. */
function inlineSearch(registry: ArgRegistry): InlineSearch {
  const parentKeys = new Set(Object.keys(registry).filter(key => registry[key].length > 0).map(normalizedCommandKey));
  const matches = new Map<string, ReturnType<InlineSearch>>();
  return typed => {
    const known = matches.get(typed);
    if (known !== undefined) return known;
    const ranked = searchAnchoredArgs(typed, registry);
    const best = ranked?.find(({ completion }) => !parentKeys.has(normalizedCommandKey(completionInsertText(completion))) && typedOut(completion, typed));
    const match = best ? { replacement: completionInsertText(best.completion) } : ranked?.length ? {} : null;
    matches.set(typed, match);
    return match;
  };
}

/**
 * Resolve the longest run of words after an inline modifier to its first
 * complete argument. Prose follows, so "please /model op fix" names a model
 * rather than stopping at the "openai" provider and reading "fix" as a model id.
 */
function inlineCommandShorthand(text: string, root: WordPosition, search: InlineSearch): SlashShorthand | null {
  let shorthand: SlashShorthand | null = null;
  let previous = root;
  for (let word = wordFrom(text, root.end); word; previous = word, word = wordFrom(text, word.end)) {
    if (word.word.startsWith("/") || text.slice(previous.end, word.start).includes("\n")) break;
    const match = search(text.slice(root.start, word.end));
    // Matches only shrink as words are added, so the first miss ends the run.
    if (!match) break;
    if (match.replacement !== undefined) shorthand = { start: root.start, end: word.end, replacement: match.replacement };
  }
  return shorthand;
}

/**
 * Find slash shorthands that submission expands. A single-line prompt starting
 * with "/" resolves to the autocomplete popup's first option ("/mod opus" →
 * "/model anthropic claude-opus-5-5"); input that matches nothing, such as
 * "/goal <objective>", is left alone. Otherwise inline modifiers resolve their
 * arguments and leave any prose after them. /queue targets are never rewritten.
 */
export function findSlashShorthands(state: RenderState, text: string, roots?: readonly SlashRoot[]): SlashShorthand[] {
  if (!text.includes("/")) return [];
  const promptCommand = promptCommandShorthand(state, text, wordFrom(text, 0)!);
  if (promptCommand) return [promptCommand];

  const inlineArgs = slashArgRegistry(state, getInlineCommandArgs);
  const searches = new Map<string, InlineSearch>();
  const shorthands: SlashShorthand[] = [];
  for (const root of roots ?? slashRoots(state, text)) {
    if (!INLINE_ROOT_NAMES.has(root.word)) continue;
    let search = searches.get(root.word);
    if (!search) searches.set(root.word, search = inlineSearch(inlineArgs(root.word)));
    const shorthand = inlineCommandShorthand(text, root, search);
    if (shorthand) shorthands.push(shorthand);
  }
  return shorthands;
}

export interface SubmittedPrompt {
  text: string;
  /** Original matches keyed by the end of /queue in the expanded text. Null means global. */
  queueTargets?: ReadonlyMap<number, QueueTargetAtMatch | null>;
}

/** Bind /queue before expanding later modifiers. For example, expanding
 * "Ask /effort lo" must not redirect a wait on Ask to a different chat
 * named "Ask /effort low". Preview and application use the same matches. */
export function resolveSubmittedPrompt(state: RenderState, text: string): SubmittedPrompt {
  const roots = slashRoots(state, text);
  const edits = findSlashShorthands(state, text, roots);
  if (!edits.length) return { text };
  let queueTargets: Map<number, QueueTargetAtMatch | null> | undefined;
  let expanded = "";
  let through = 0;
  let next = 0;
  for (const root of roots) {
    const edit = edits[next];
    if (!edit) break;
    if (edit.start === root.start) {
      expanded += text.slice(through, edit.start) + edit.replacement;
      through = edit.end;
      next++;
    } else if (root.queueTarget !== undefined) {
      const shift = expanded.length - through;
      const match = root.queueTarget;
      (queueTargets ??= new Map()).set(root.end + shift, match && { target: match.target, end: match.end + shift });
    }
  }
  return { text: expanded + text.slice(through), queueTargets };
}

/** Expanded text only. Use resolveSubmittedPrompt when parsing inline commands. */
export function resolveSlashShorthands(state: RenderState, text: string): string {
  return resolveSubmittedPrompt(state, text).text;
}
