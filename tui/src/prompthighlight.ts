/**
 * Prompt line syntax highlighting for commands and macros.
 *
 * Highlights valid slash commands and macros (and their recognized
 * arguments, including shorthands submission resolves) with a distinctive
 * color in the prompt input area.
 * ANSI-aware: output composes correctly with visual selection
 * highlighting applied afterward.
 */

import type { RenderState } from "./state";
import { commandList, getCommandArgs, macroDisplayContext } from "./commands";
import { macroErrorRange } from "./usermacros/guide";
import { isMacroCommandText, parseMacroCommand } from "./usermacros/parse";
import { isMacroName, getMacroArgs, macroEnvironmentForState } from "./macros";
import { INLINE_COMMANDS, getInlineCommandArgs } from "./inlineeffort";
import { findSlashShorthands, slashRoots, wordFrom, type SlashRoot } from "./slashsearch";
import { theme } from "./theme";

// ── Valid names & args ────────────────────────────────────────────

let validCommandNames: Set<string> | null = null;

function isValidCommandName(name: string): boolean {
  validCommandNames ??= new Set([
    ...commandList().map(c => c.name),
    "/exit",  // alias not in commandList() (filtered out for display)
  ]);
  return validCommandNames.has(name);
}


const VALID_INLINE_COMMAND_NAMES = new Set(INLINE_COMMANDS.map(c => c.name));

function buildValidArgs(state: RenderState, baseName?: string): Record<string, Set<string>> {
  const argNames = (args: Array<{ name: string; insertText?: string; aliases?: string[] }>): string[] =>
    args.flatMap(arg => [arg.name, ...(arg.insertText ? [arg.insertText] : []), ...(arg.aliases ?? [])]);
  return {
    ...Object.fromEntries(
      Object.entries(getCommandArgs(state, baseName)).map(([cmd, args]) => [cmd, new Set(argNames(args))]),
    ),
    ...Object.fromEntries(
      Object.entries(getInlineCommandArgs(state, baseName)).map(([cmd, args]) => [cmd, new Set(argNames(args))]),
    ),
    ...Object.fromEntries(
      Object.entries(getMacroArgs(baseName, macroEnvironmentForState(state))).map(([cmd, args]) => [cmd, new Set(argNames(args))]),
    ),
  };
}

function customModelProviders(state: RenderState): Set<string> {
  return new Set(
    state.providerRegistry
      .filter((provider) => provider.allowsCustomModels)
      .map((provider) => provider.id),
  );
}

// ── Span detection ───────────────────────────────────────────────

/** A highlighted range; `color` defaults to the command colour (a /macro error is red). */
interface Span { start: number; end: number; color?: string }

/**
 * Find buffer ranges that contain valid command/macro tokens.
 * Each span covers the command name and as many recognized nested
 * arguments as possible (e.g. "/tool install discord" highlights fully).
 */
function findCommandSpans(
  buffer: string,
  roots: readonly SlashRoot[],
  getValidArgs: (baseName: string) => Record<string, Set<string>>,
  getProvidersWithCustomModels: () => Set<string>,
): Span[] {
  const spans: Span[] = [];
  const promptStart = buffer.search(/\S/);

  for (const firstWord of roots) {
    // Commands are only commands at the start of a prompt.  Macros and
    // explicitly registered inline commands can appear anywhere.
    const baseCmd = firstWord.word;
    const isPromptCommand = firstWord.start === promptStart && isValidCommandName(baseCmd);
    const isInlineSlash = isMacroName(baseCmd) || VALID_INLINE_COMMAND_NAMES.has(baseCmd);
    if (!isPromptCommand && !isInlineSlash) continue;
    let spanEnd = firstWord.end;

    if (baseCmd === "/queue") {
      spanEnd = firstWord.queueTarget?.end ?? spanEnd;
      spans.push({ start: firstWord.start, end: spanEnd });
      continue;
    }

    // Walk through subsequent words, extending highlight while args are valid
    let key = baseCmd;
    let validArgs: Record<string, Set<string>> | null = null;
    for (let word = wordFrom(buffer, firstWord.end); word; word = wordFrom(buffer, word.end)) {
      validArgs ??= getValidArgs(baseCmd);
      const arg = baseCmd === "/fast" || baseCmd === "/ultrafast" ? word.word.toLowerCase() : word.word;
      if (validArgs[key]?.has(arg)) {
        spanEnd = word.end;
        key = key + " " + arg;
      } else if (key.startsWith("/model ") && !word.word.startsWith("/") && getProvidersWithCustomModels().has(key.slice("/model ".length))) {
        spanEnd = word.end;
        break;
      } else {
        break;
      }
    }

    spans.push({ start: firstWord.start, end: spanEnd });
  }

  return spans;
}

function commandSpans(state: RenderState, buffer: string, roots = slashRoots(state, buffer, true)): Span[] {
  const validArgsByBase = new Map<string, Record<string, Set<string>>>();
  let providersWithCustomModels: Set<string> | null = null;
  return findCommandSpans(
    buffer,
    roots,
    (baseName) => {
      let validArgs = validArgsByBase.get(baseName);
      if (!validArgs) {
        validArgs = buildValidArgs(state, baseName);
        validArgsByBase.set(baseName, validArgs);
      }
      return validArgs;
    },
    () => providersWithCustomModels ??= customModelProviders(state),
  );
}

/**
 * A /macro line highlights like any command (its subcommand, and the name for
 * edit/rm, are ordinary arguments), with the wrong part, if any, in red over
 * it. Enter never resolves shorthands for /macro, so none are highlighted.
 */
function macroCommandSpans(state: RenderState, buffer: string): Span[] {
  const parse = parseMacroCommand(buffer, state.cursorPos, macroDisplayContext(state));
  const error = parse ? macroErrorRange(parse) : null;
  const spans: Span[] = [];
  let end = 0;
  for (const span of commandSpans(state, buffer).sort((a, b) => a.start - b.start)) {
    // A macro name inside a command span ("/macro rm /brief") is already covered.
    if (span.start < end) continue;
    end = span.end;
    if (!error || span.end <= error.start || span.start >= error.end) {
      spans.push(span);
      continue;
    }
    if (span.start < error.start) spans.push({ start: span.start, end: error.start });
    if (span.end > error.end) spans.push({ start: error.end, end: span.end });
  }
  if (error) spans.push(error);
  return spans.sort((a, b) => a.start - b.start);
}

export function getPromptHighlightRanges(state: RenderState, buffer: string): Span[] {
  if (!buffer.includes("/")) return [];
  if (isMacroCommandText(buffer)) return macroCommandSpans(state, buffer);
  const roots = slashRoots(state, buffer, true);
  const spans = commandSpans(state, buffer, roots);

  // Both passes visit the same roots in order. Merge sendable shorthands
  // ("/model opus") without searching all the preceding commands each time.
  const shorthands = findSlashShorthands(state, buffer, roots);
  if (!shorthands.length) return spans;
  const ranges: Span[] = [];
  let index = 0;
  for (const { start, end } of shorthands) {
    while (index < spans.length && spans[index].start < start) ranges.push(spans[index++]);
    const span = spans[index];
    if (span?.start === start) {
      span.end = Math.max(span.end, end);
      ranges.push(span);
      index++;
    } else ranges.push({ start, end });
  }
  while (index < spans.length) ranges.push(spans[index++]);
  return ranges;
}

// ── Line highlighting ────────────────────────────────────────────

/**
 * Apply command/macro highlighting to wrapped prompt input lines.
 *
 * Takes the visible lines from getInputLines (which may be a scrolled
 * window into the full set of wrapped lines), the original buffer,
 * and each visible line's buffer start offset (`lineStarts`).
 */
export function highlightPromptInput(
  state: RenderState,
  lines: string[],
  buffer: string,
  lineStarts: number[],
): string[] {
  if (!buffer.includes("/")) return lines;
  const spans = getPromptHighlightRanges(state, buffer);
  if (spans.length === 0) return lines;

  return lines.map((line, i) => {
    const lineStart = lineStarts[i];
    if (lineStart === undefined) return line;
    const lineEnd = lineStart + line.length;

    // Collect overlapping highlight regions (in visible column space)
    const regions: { col: number; len: number; color: string }[] = [];
    for (const span of spans) {
      if (span.end <= lineStart || span.start >= lineEnd) continue;
      const colStart = Math.max(0, span.start - lineStart);
      const colEnd = Math.min(line.length, span.end - lineStart);
      regions.push({ col: colStart, len: colEnd - colStart, color: span.color ?? theme.command });
    }

    if (regions.length === 0) return line;

    // Build the line with ANSI color applied to highlighted regions
    let result = "";
    let pos = 0;
    for (const { col, len, color } of regions) {
      if (col > pos) result += line.slice(pos, col);
      result += color + line.slice(col, col + len) + theme.reset;
      pos = col + len;
    }
    if (pos < line.length) result += line.slice(pos);

    return result;
  });
}
