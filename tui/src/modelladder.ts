/**
 * The model ladder: Shift+Up / Shift+Down step the open conversation one rung
 * up or down. Claude steps through the curated family/effort pairs below.
 * OpenAI and Gemini step through supported efforts on the latest Astra and
 * Neon respectively. All three resolve their models from the daemon catalog.
 *
 * While the conversation streams, a model switch waits for the turn to end
 * (the daemon holds it: pendingModel on the summary) and the ladder steps on
 * from the waiting model; stepping back to the running model drops it.
 * Effort-only steps apply at once. The animation is modelladder-anim.ts.
 */

import type { ConversationSummary, EffortLevel, ModelId, PendingModelSelection, ProviderId } from "./messages";
import { focusedConversation, getModelInfo, getProviderInfo, isStreaming, type RenderState } from "./state";
import { applyProviderModelSelection, providerSupportsFastMode } from "./commands/shared";
import { EFFORT_LEVELS, normalizeEffortForModel, supportsEffort } from "./messages";
import { terminalColorLevel } from "./theme";
import { topbarLadderPalette, topbarModelLabel } from "./topbar";
import {
  CUE_MS,
  ladderAnimationDone,
  ladderLabelCells,
  ladderNextFrameDelay,
  labelCells,
  waitingRgb,
  type LadderAnimation,
  type LadderCell,
  type LadderDirection,
} from "./modelladder-anim";

export type ClaudeFamily = "haiku" | "sonnet" | "opus" | "fable";

export interface LadderRung {
  family: ClaudeFamily;
  effort: EffortLevel;
}

export const MODEL_LADDER: readonly LadderRung[] = [
  { family: "sonnet", effort: "medium" },
  { family: "opus", effort: "high" },
  { family: "opus", effort: "xhigh" },
  { family: "fable", effort: "high" },
  { family: "fable", effort: "xhigh" },
];

const FAMILY_RANK: Record<ClaudeFamily, number> = { haiku: 0, sonnet: 1, opus: 2, fable: 3 };

/** Presses closer together than this are dropped, so a held key climbs a rung at a time instead of piling up. */
export const LADDER_MIN_STEP_MS = 110;
/** How long the TUI keeps its own selection over daemon summaries that predate it. */
export const LADDER_PENDING_MS = 5000;

const CLAUDE_ID_RE = /^claude-(haiku|sonnet|opus|fable)-(\d+)(?:-(\d{1,2}))?(?=$|[-[])/;

export function claudeFamily(model: ModelId): ClaudeFamily | null {
  return (CLAUDE_ID_RE.exec(model)?.[1] as ClaudeFamily | undefined) ?? null;
}

/** The newest catalog model of `family` (highest version; the plain id wins a tie). */
export function latestFamilyModel(models: readonly ModelId[], family: ClaudeFamily): ModelId | null {
  let best: { id: ModelId; major: number; minor: number } | null = null;
  for (const id of models) {
    const match = CLAUDE_ID_RE.exec(id);
    if (!match || match[1] !== family) continue;
    const major = Number(match[2]);
    const minor = match[3] ? Number(match[3]) : 0;
    if (!best || major > best.major || (major === best.major && minor > best.minor)
        || (major === best.major && minor === best.minor && id.length < best.id.length)) {
      best = { id, major, minor };
    }
  }
  return best?.id ?? null;
}

const versionOrder = new Intl.Collator("en", { numeric: true });

export function providerLadder(state: RenderState, provider: ProviderId): PendingModelSelection[] {
  const models = getProviderInfo(state, provider)?.models ?? [];
  if (provider === "anthropic") {
    const ids = models.map(model => model.id);
    return MODEL_LADDER.flatMap(({ family, effort }) => {
      const model = latestFamilyModel(ids, family);
      return model ? [{ provider, model, effort }] : [];
    });
  }
  const pattern = provider === "openai" ? /^gpt-\d+(?:\.\d+)*-astra$/
    : provider === "gemini" ? /^gemini-\d+(?:\.\d+)*-neon$/ : null;
  if (!pattern) return [];
  const latest = models.filter(model => pattern.test(model.id))
    .sort((a, b) => versionOrder.compare(b.id, a.id))[0];
  if (!latest) return [];
  return EFFORT_LEVELS.filter(effort => supportsEffort(latest, effort))
    .map(effort => ({ provider, model: latest.id, effort }));
}

/** On a single-model ladder the current effort sets the starting position,
 * even when entering from a different model in the same provider. */
function rungKey({ provider, model, effort }: PendingModelSelection): number | null {
  const rank = EFFORT_LEVELS.indexOf(effort);
  if (provider !== "anthropic") return rank;
  const family = claudeFamily(model);
  return family ? FAMILY_RANK[family] * EFFORT_LEVELS.length + rank : null;
}

function selectionRung(rungs: PendingModelSelection[], selection: PendingModelSelection): number | null {
  const key = rungKey(selection);
  const index = rungs.findIndex(rung => rung.provider === selection.provider && rungKey(rung) === key);
  return index >= 0 ? index : null;
}

export type LadderStep =
  | { type: "rung"; rung: number }
  | { type: "end" }
  | { type: "none" };

/** Find the nearest supported rung in the requested direction. */
export function ladderStep(rungs: PendingModelSelection[], from: PendingModelSelection, dir: LadderDirection): LadderStep {
  const here = rungKey(from);
  if (here === null || !rungs.length) return { type: "none" };
  for (let i = dir > 0 ? 0 : rungs.length - 1; i >= 0 && i < rungs.length; i += dir) {
    const key = rungKey(rungs[i]);
    if (key !== null && (key - here) * dir > 0) return { type: "rung", rung: i };
  }
  // At a limit, a different model can still move onto Astra or Neon.
  const edge = dir > 0 ? rungs.length - 1 : 0;
  if (from.provider !== "anthropic" && from.model !== rungs[edge].model) return { type: "rung", rung: edge };
  return { type: "end" };
}

/** What a step sends to the daemon. */
export interface LadderDaemon {
  setModel(convId: string, provider: ProviderId, model: ModelId, effort?: EffortLevel, fastMode?: RenderState["fastMode"]): void;
  setEffort(convId: string, effort: EffortLevel): void;
}

/** A step on its way to the daemon: what the conversation's summary will say once it lands. */
interface LadderStepInFlight extends PendingModelSelection {
  convId: string;
  /** The step waits for the turn to end (pendingModel), rather than taking effect. */
  queued: boolean;
  expiresAt: number;
  /** The selection before this run of presses, restored if the daemon rejects it. */
  before: { provider: ProviderId; model: ModelId; effort: EffortLevel; fastMode: RenderState["fastMode"] };
  /** Newest daemon summary held back meanwhile: the truth if the change fails. */
  held: ConversationSummary | null;
}

export interface ModelLadderState {
  anim: LadderAnimation | null;
  inFlight: LadderStepInFlight | null;
  lastPressAt: number;
  /** What the bar last showed for the open conversation, so changes from elsewhere animate too. */
  shown: { convId: string | null; label: string; queued: PendingModelSelection | null } | null;
}

export type LadderPress = "stepped" | "queued" | "end" | "ignored";

let animationsOverride: boolean | null = null;

/** Animations need wall-clock frames and enough colour to show a wash. */
export function ladderAnimationsAvailable(): boolean {
  return animationsOverride ?? terminalColorLevel !== "16";
}

export function setLadderAnimationsForTest(enabled: boolean | null): void {
  animationsOverride = enabled;
}

function sameSelection(a: PendingModelSelection | null, b: PendingModelSelection | null): boolean {
  return a === b || (!!a && !!b && a.provider === b.provider && a.model === b.model && a.effort === b.effort && a.fastMode === b.fastMode);
}

/** The model switch waiting for the open conversation's turn to end, as the bar should show it. */
export function queuedModel(state: RenderState): PendingModelSelection | null {
  const inFlight = state.modelLadder?.inFlight;
  if (inFlight && inFlight.convId === state.convId) {
    const { provider, model, effort, fastMode } = inFlight;
    return inFlight.queued ? { provider, model, effort, ...(fastMode !== undefined ? { fastMode } : {}) } : null;
  }
  if (!state.convId) return null;
  return focusedConversation(state)?.pendingModel ?? null;
}

/** The label the bar shows on the right: the waiting model while there is one. */
export function ladderLabel(state: RenderState, queued = queuedModel(state)): string {
  if (!queued) return topbarModelLabel(state);
  const speed = queued.fastMode ?? (providerSupportsFastMode(state, queued.provider, queued.model, state.fastMode) && state.fastMode);
  return topbarModelLabel(state, queued.model, queued.effort, queued.provider, speed);
}

function startAnimation(state: RenderState, ladder: ModelLadderState, rungs: PendingModelSelection[], labels: readonly string[], now: number): LadderAnimation {
  const previous = ladder.anim && ladder.anim.convId === state.convId && !ladderAnimationDone(ladder.anim, now) ? ladder.anim : null;
  const rungLabels = rungs.map(({ provider, model, effort }) => topbarModelLabel(state, model, effort, provider));
  const slot = Math.max(previous?.slot ?? 0, ...[...labels, ...rungLabels].map(label => Array.from(label).length));
  const anim: LadderAnimation = previous ?? {
    convId: state.convId,
    slot,
    rungCount: rungs.length,
    rung: null,
    rungAt: now,
    lastPressAt: now,
    lastFrameAt: now,
    morph: null,
    cue: null,
    waiting: null,
  };
  anim.slot = slot;
  anim.rungCount = rungs.length;
  anim.lastPressAt = now;
  anim.lastFrameAt = now;
  return anim;
}

function ladderState(state: RenderState): ModelLadderState {
  state.modelLadder ??= { anim: null, inFlight: null, lastPressAt: -Infinity, shown: null };
  return state.modelLadder;
}

/** Where the waiting switch sits relative to the running model. */
function waitingDirection(state: RenderState, queued: PendingModelSelection, fallback: LadderDirection): LadderDirection {
  if (state.provider !== queued.provider) return fallback;
  const from = rungKey(state);
  const to = rungKey(queued);
  if (from === null || to === null) return fallback;
  const delta = to - from;
  return delta > 0 ? 1 : delta < 0 ? -1 : fallback;
}

/** The label cells on screen now: mid-animation, waiting (dimmed) or at rest. */
function shownCells(state: RenderState, ladder: ModelLadderState, label: string, waiting: boolean, now: number): LadderCell[] {
  const palette = topbarLadderPalette();
  if (ladder.anim && ladder.anim.convId === state.convId && !ladderAnimationDone(ladder.anim, now)) {
    return ladderLabelCells(ladder.anim, label, now, palette);
  }
  return labelCells(label, waiting ? waitingRgb(palette) : null);
}

/**
 * Shift+Up (dir 1) / Shift+Down (dir -1). Applies the step to the open
 * conversation (or the draft), tells the daemon, and starts the animation.
 */
export function pressModelLadder(
  state: RenderState,
  dir: LadderDirection,
  daemon: LadderDaemon,
  now = Date.now(),
  animate = ladderAnimationsAvailable(),
): LadderPress {
  if (state.sshConnecting) return "ignored";
  const queued = queuedModel(state);
  const from = queued ?? { provider: state.provider, model: state.model, effort: state.effort };
  const rungs = providerLadder(state, from.provider);
  const step = ladderStep(rungs, from, dir);
  if (step.type === "none") return "ignored";
  const ladder = ladderState(state);
  if (now - ladder.lastPressAt < LADDER_MIN_STEP_MS) return "ignored";
  ladder.lastPressAt = now;

  const fromLabel = ladderLabel(state, queued);
  const fromCells = shownCells(state, ladder, fromLabel, !!queued, now);
  const runningRung = selectionRung(rungs, state);

  if (step.type === "end") {
    if (animate) {
      const anim = startAnimation(state, ladder, rungs, [fromLabel], now);
      if (!queued) {
        if (anim.rung !== runningRung) anim.rungAt = now;
        anim.rung = runningRung ?? (dir > 0 ? rungs.length - 1 : 0);
      }
      // Holding against the end keeps the meter up without restarting the pulse.
      if (anim.cue?.kind !== "end" || now - anim.cue.startAt >= CUE_MS) anim.cue = { kind: "end", startAt: now, dir };
      ladder.anim = anim;
    }
    return "end";
  }

  const { provider, model, effort: targetEffort } = rungs[step.rung];
  const effort = normalizeEffortForModel(getModelInfo(state, provider, model), targetEffort);
  const switchesModel = state.provider !== provider || model !== state.model;
  const convId = state.convId;
  const waits = !!convId && switchesModel && isStreaming(state);
  const before = { provider: state.provider, model: state.model, effort: state.effort, fastMode: state.fastMode };

  // An effort step on a waiting /model selection keeps its explicit speed.
  const fastMode = waits && queued?.provider === provider && queued.model === model ? queued.fastMode : undefined;
  if (convId) {
    if (waits) {
      daemon.setModel(convId, provider, model, effort, fastMode);
    } else if (switchesModel || queued) {
      // Idle: takes effect. Streaming, back to the running model: drops the waiting one.
      if (switchesModel) applyProviderModelSelection(state, provider, model);
      daemon.setModel(convId, provider, model, effort);
    } else if (effort !== state.effort) {
      daemon.setEffort(convId, effort);
    }
    if (!waits) state.effort = effort;
    const carried = ladder.inFlight?.convId === convId ? ladder.inFlight : null;
    ladder.inFlight = {
      convId,
      provider,
      model,
      effort,
      fastMode,
      queued: waits,
      expiresAt: now + LADDER_PENDING_MS,
      before: carried?.before ?? before,
      held: carried?.held ?? null,
    };
  } else {
    if (switchesModel) applyProviderModelSelection(state, provider, model);
    state.effort = effort;
  }

  const nextQueued: PendingModelSelection | null = waits ? { provider, model, effort, fastMode } : null;
  const label = ladderLabel(state, nextQueued);
  ladder.shown = { convId, label, queued: nextQueued };
  if (animate) {
    const anim = startAnimation(state, ladder, rungs, [fromLabel, label], now);
    anim.morph = { from: fromCells, startAt: now, dir };
    anim.cue = null;
    const lit = waits ? runningRung : step.rung;
    if (anim.rung !== lit) anim.rungAt = now;
    anim.rung = lit;
    anim.waiting = nextQueued
      ? { rung: step.rung, dir: waitingDirection(state, nextQueued, dir), since: anim.waiting?.since ?? now }
      : null;
    ladder.anim = anim;
  } else {
    ladder.anim = null;
  }
  return waits ? "queued" : "stepped";
}

/**
 * Before each top-bar frame: notice when the waiting switch changed without a
 * press here (another client, /model, the turn ending) and animate that too.
 */
export function syncModelLadder(state: RenderState, now = Date.now(), animate = ladderAnimationsAvailable()): void {
  const ladder = state.modelLadder;
  const queued = queuedModel(state);
  if (!ladder && !queued) return;
  const ls = ladderState(state);
  const label = ladderLabel(state, queued);
  const shown = ls.shown;
  ls.shown = { convId: state.convId, label, queued };
  if (!animate) return;
  if (!shown || shown.convId !== state.convId) {
    // Another conversation is open: show its waiting switch as it stands, at rest.
    if (ls.anim && ls.anim.convId !== state.convId) ls.anim = null;
    return;
  }
  // Only the waiting switch animates here; other label changes (/effort, a
  // proxy's state) just show.
  if (sameSelection(shown.queued, queued)) return;
  const fromCells = shownCells(state, ls, shown.label, !!shown.queued, now);
  const applied = !queued && !!shown.queued && shown.queued.model === state.model;
  const dir: LadderDirection = queued
    ? waitingDirection(state, queued, 1)
    : shown.queued && ls.anim?.waiting ? (applied ? ls.anim.waiting.dir : (-ls.anim.waiting.dir as LadderDirection)) : 1;
  const rungs = providerLadder(state, queued?.provider ?? state.provider);
  const runningRung = selectionRung(rungs, state);
  const anim = startAnimation(state, ls, rungs, [shown.label, label], now);
  anim.morph = { from: fromCells, startAt: now, dir };
  anim.cue = null;
  if (anim.rung !== runningRung) anim.rungAt = now;
  anim.rung = runningRung;
  anim.waiting = queued ? { rung: selectionRung(rungs, queued), dir, since: anim.waiting?.since ?? now } : null;
  ls.anim = anim;
}

/**
 * A daemon summary for the open conversation, before it is applied: true when
 * it predates the ladder's latest step and must not put the old selection back
 * on screen while the step is on its way (a held key sends several).
 */
export function ladderHoldsSummary(state: RenderState, summary: ConversationSummary, now = Date.now()): boolean {
  const inFlight = state.modelLadder?.inFlight;
  if (!inFlight || inFlight.convId !== summary.id) return false;
  const waiting = summary.pendingModel;
  const landed = summary.provider === inFlight.provider && summary.model === inFlight.model && summary.effort === inFlight.effort && !waiting;
  const queuedThere = !!waiting && waiting.provider === inFlight.provider && waiting.model === inFlight.model && waiting.effort === inFlight.effort;
  // A queued step can also land outright: the turn ended before it arrived.
  if (now > inFlight.expiresAt || landed || (inFlight.queued && queuedThere)) {
    state.modelLadder!.inFlight = null;
    return false;
  }
  inFlight.held = summary;
  return true;
}

/** The daemon refused something for `convId` mid-step: show what it really has, with a refusal cue. */
export function releaseLadderOnError(state: RenderState, convId: string | undefined, now = Date.now()): void {
  const ladder = state.modelLadder;
  const inFlight = ladder?.inFlight;
  if (!ladder || !inFlight || !convId || inFlight.convId !== convId) return;
  ladder.inFlight = null;
  if (state.convId !== convId) return;
  const truth = inFlight.held ?? inFlight.before;
  if (truth.provider === state.provider) {
    state.model = truth.model;
    state.effort = truth.effort;
    state.fastMode = truth.fastMode;
  }
  if (ladder.anim && ladder.anim.convId === convId) {
    ladder.anim.cue = { kind: "refused", startAt: now, dir: 1 };
    ladder.anim.lastPressAt = now;
  }
}

/** Ms until the top bar's next ladder frame, or null when nothing is playing (clears a finished one). */
export function modelLadderFrameDelay(state: RenderState, now = Date.now()): number | null {
  const anim = state.modelLadder?.anim;
  if (!anim) return null;
  if (anim.convId !== state.convId) {
    state.modelLadder!.anim = null;
    return null;
  }
  const delay = ladderNextFrameDelay(anim, now);
  if (delay === null) state.modelLadder!.anim = null;
  return delay;
}
