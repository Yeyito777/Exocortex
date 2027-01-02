/**
 * The right-hand column's cards (Tasks, Subscriptions, Scratchpad), top to
 * bottom, and which of them each conversation keeps folded to its header row
 * (Shift+click on the header toggles it). Folds are per conversation and
 * persist with the rest of a route's view (startingstate.ts), like scroll
 * positions.
 */

import type { RenderState } from "./state";

export type SideCard = "tasks" | "subscriptions" | "scratchpad";

export const SIDE_CARDS: readonly SideCard[] = ["tasks", "subscriptions", "scratchpad"];

/** What a conversation keeps small: a card folded to its header, or its drawn scratchpad shrunk to the height of the other cards. */
export type CardFold = SideCard | "drawing";

const CARD_FOLDS: readonly CardFold[] = [...SIDE_CARDS, "drawing"];

/** Folds by conversation id, as saved: only conversations with one appear. */
export type SerializedFoldedCards = Record<string, CardFold[]>;

export function isCardFolded(state: RenderState, card: SideCard): boolean {
  return state.convId !== null && (state.foldedCards.get(state.convId)?.has(card) ?? false);
}

/** Add the focused conversation's fold or remove it; true when it is now there. */
function toggleFold(state: RenderState, fold: CardFold): boolean {
  const convId = state.convId;
  if (!convId) return false;
  const folds = state.foldedCards.get(convId) ?? new Set<CardFold>();
  const added = !folds.delete(fold);
  if (added) folds.add(fold);
  if (folds.size > 0) state.foldedCards.set(convId, folds);
  else state.foldedCards.delete(convId);
  return added;
}

/** Fold the focused conversation's card to its header, or unfold it; a folded card is never expanded. */
export function toggleCardFold(state: RenderState, card: SideCard): void {
  if (!toggleFold(state, card)) return;
  if (card === "tasks") state.taskPanelExpansion = null;
  if (card === "subscriptions") state.subscriptionsExpansion = null;
  if (card === "scratchpad") state.scratchpadExpansion = null;
}

export function isDrawingShrunk(state: RenderState): boolean {
  return state.convId !== null && (state.foldedCards.get(state.convId)?.has("drawing") ?? false);
}

/** Shrink the focused conversation's drawn scratchpad, or show all of it again (collapsing any other card). */
export function toggleDrawingShrunk(state: RenderState): void {
  if (toggleFold(state, "drawing")) state.scratchpadExpansion = null;
  else collapseOtherExpansions(state, "scratchpad");
}

/** At most one card is expanded: expanding `card` collapses the others. */
export function collapseOtherExpansions(state: RenderState, card: SideCard): void {
  if (card !== "tasks") state.taskPanelExpansion = null;
  if (card !== "subscriptions") state.subscriptionsExpansion = null;
  if (card !== "scratchpad") state.scratchpadExpansion = null;
}

/** Drop folds of conversations the daemon no longer has. */
export function pruneFoldedCards(state: RenderState, validConversationIds: Iterable<string>): void {
  const valid = new Set(validConversationIds);
  for (const convId of state.foldedCards.keys()) {
    if (!valid.has(convId)) state.foldedCards.delete(convId);
  }
}

export function captureFoldedCards(state: RenderState): SerializedFoldedCards {
  return Object.fromEntries([...state.foldedCards]
    .filter(([, cards]) => cards.size > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([convId, cards]) => [convId, CARD_FOLDS.filter(card => cards.has(card))]));
}

export function applyFoldedCards(state: RenderState, folded: SerializedFoldedCards): void {
  state.foldedCards = new Map(Object.entries(folded).map(([convId, cards]) => [convId, new Set(cards)]));
}

/** Older files have none; a malformed entry only loses that conversation's folds. */
export function parseFoldedCards(value: unknown): SerializedFoldedCards {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const parsed: SerializedFoldedCards = {};
  for (const [convId, cards] of Object.entries(value)) {
    if (!convId || !Array.isArray(cards)) continue;
    const valid = CARD_FOLDS.filter(card => cards.includes(card));
    if (valid.length > 0) parsed[convId] = valid;
  }
  return parsed;
}
