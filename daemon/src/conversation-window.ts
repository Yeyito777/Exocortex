/**
 * Runtime-only references to a compacted archive. Never persisted.
 *
 * Workers verify the sealed checkpoint, real tail, and requested archive bytes.
 * The foreground holds a sealed prefix descriptor and real messages after the
 * compact boundary, not a per-row representation of old history. Hash proofs
 * are bound to exact object/content references, not to caller-supplied metadata.
 * Missing or changed proofs fail closed; archive references must never be
 * serialized as canonical messages or submitted to a provider.
 */
import type { Conversation, StoredMessage } from "./messages";
import type { ArchiveHashCursor } from "./conversation-load-protocol";
import type { CheckpointHashAnchor } from "./checkpoint-tail-integrity";

export interface ArchiveProofSnapshot {
  ref: StoredMessage;
  role: StoredMessage["role"];
  content: StoredMessage["content"];
  providerData: StoredMessage["providerData"];
  replay: boolean;
}

export interface ArchiveWindow {
  handle: string;
  conversationId: string;
  prefixHash: string;
  path: string;
  archivedBytes: number;
  prefixSequence: number;
  prefixHistoryCount: number;
  hashAnchor?: CheckpointHashAnchor;
  /** A sealed prefix descriptor. messages contains only rows at/after prefixSequence. */
  sparse?: {
    userCount: number;
    messageCount: number;
    instructions: StoredMessage[];
    /**
     * Set when nothing in memory stands for the rows left out, unlike those a
     * compaction summary replaced: a Claude chat loaded from a recent prompt on
     * (load-start.ts). What a turn reads of them is here, and whatever needs
     * more has to load them.
     */
    recent?: {
      /** Sequences of the instructions among the rows left out that no checkpoint covers. */
      instructions: number[];
      /** The last notice of each kind and the last compaction among them, by sequence. */
      notices: ReadonlyMap<number, StoredMessage>;
      hasCheckpoint: boolean;
    };
  };
  headers: StoredMessage[];
}

/**
 * `snapshot` and `hashes` only ever grow, and copies of a transcript share
 * them: this proof covers the first `length` snapshots, `historyCount` replay
 * messages, and what lies past that belongs to a longer copy.
 */
interface Proof {
  window: ArchiveWindow;
  snapshot: ArchiveProofSnapshot[];
  length: number;
  historyCount: number;
  hashes: Map<number, string>;
}

const headers = new WeakMap<StoredMessage, { window: ArchiveWindow; sequence: number }>();
const proofs = new WeakMap<StoredMessage[], Proof>();

function snapshot(messages: StoredMessage[]): ArchiveProofSnapshot[] {
  return messages.map(ref => ({ ref, role: ref.role, content: ref.content, providerData: ref.providerData, replay: replay(ref) }));
}

function replayCount(window: ArchiveWindow, saved: ArchiveProofSnapshot[], length = saved.length): number {
  let count = window.sparse ? window.prefixHistoryCount : 0;
  for (let i = 0; i < length; i++) if (saved[i].replay) count++;
  return count;
}

function replay(message: StoredMessage): boolean {
  return message.role !== "system" && message.role !== "system_instructions" && message.metadata?.kind !== "context_warning";
}

function freezeJson(value: unknown): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const item of Object.values(value)) freezeJson(item);
  Object.freeze(value);
}

export function freezeArchiveCheckpoint(value: unknown): void { freezeJson(value); }

/** Canonical replay content is immutable; replacement invalidates the proof. */
export function freezeReplayContent(messages: StoredMessage[]): void {
  for (const message of messages) {
    freezeJson(message.content);
    freezeJson(message.providerData);
  }
}

function matches(messages: StoredMessage[], saved: ArchiveProofSnapshot[], through = messages.length): boolean {
  if (through > saved.length) return false;
  for (let i = 0; i < through; i++) {
    if (!same(messages[i], saved[i])) return false;
  }
  return true;
}

function same(message: StoredMessage | undefined, old: ArchiveProofSnapshot): boolean {
  return !!message && message === old.ref && message.role === old.role
    && message.content === old.content && message.providerData === old.providerData
    && replay(message) === old.replay;
}

function matchesCheckpointCovered(messages: StoredMessage[], proof: Proof, window: ArchiveWindow): boolean {
  const { snapshot: saved, length } = proof;
  const count = window.hashAnchor?.historyCount;
  if (count === undefined) return window.prefixSequence <= length && matches(messages, saved, window.prefixSequence);
  let seen = window.sparse ? window.prefixHistoryCount : 0, oldIndex = 0;
  for (const message of messages) {
    if (seen === count) break;
    if (!replay(message)) continue;
    while (oldIndex < length && !saved[oldIndex].replay) oldIndex++;
    const old = oldIndex < length ? saved[oldIndex++] : undefined;
    if (!old || message !== old.ref || message.role !== old.role
        || message.content !== old.content || message.providerData !== old.providerData) return false;
    seen++;
  }
  return seen === count;
}

export function archiveWindow(messages: StoredMessage[]): ArchiveWindow | null {
  const proof = proofs.get(messages);
  if (proof) {
    const window = proof.window;
    if (messages.length < (window.sparse ? 0 : window.prefixSequence)
        || window.headers.some((header, i) => messages[i] !== header)) {
      throw new Error("Archived conversation prefix was changed");
    }
    return window;
  }
  for (let i = 0; i < messages.length; i++) {
    const header = headers.get(messages[i]);
    if (!header) continue;
    if (header.sequence !== i) throw new Error("Archived conversation prefix was reordered");
    const window = header.window;
    if (messages.length < window.prefixSequence) throw new Error("Archived conversation prefix was truncated");
    for (let j = 0; j < window.prefixSequence; j++) {
      if (messages[j] !== window.headers[j]) throw new Error("Archived conversation prefix was changed");
    }
    return window;
  }
  return null;
}

export function isArchivedMessage(message: StoredMessage): boolean {
  return headers.has(message);
}

/** Local array positions are not durable SQLite sequences for a sparse window. */
export function messageSequenceOffset(messages: readonly StoredMessage[]): number {
  const window = archiveWindow(messages as StoredMessage[]);
  return window?.sparse ? window.prefixSequence : 0;
}

export function storedMessageCount(messages: readonly StoredMessage[]): number {
  return messageSequenceOffset(messages) + messages.length;
}

export function replayHistoryCount(messages: readonly StoredMessage[]): number {
  const window = archiveWindow(messages as StoredMessage[]);
  return (window?.sparse ? window.prefixHistoryCount : 0)
    + messages.reduce((n, message) => n + Number(replay(message)), 0);
}

export function archivedUserCount(messages: StoredMessage[]): number {
  return archiveWindow(messages)?.sparse?.userCount ?? 0;
}

/** Whether the transcript begins at a recent prompt, with no summary of what came before. */
export function isRecentPart(messages: readonly StoredMessage[]): boolean {
  return archiveWindow(messages as StoredMessage[])?.sparse?.recent !== undefined;
}

/** Whether a replay needs messages before those in memory: a recent part, and no compaction since that stands for the rest. */
export function lacksOlderMessages(conv: Pick<Conversation, "messages" | "activeContext">): boolean {
  const window = archiveWindow(conv.messages);
  return window?.sparse?.recent !== undefined
    && (conv.activeContext == null || conv.activeContext.transcriptHistoryCount < window.prefixHistoryCount);
}

/** The latest message that fits, among those in memory and the notices kept of the older ones. */
export function findLatestNotice(messages: readonly StoredMessage[], fits: (message: StoredMessage) => boolean): StoredMessage | null {
  return messages.findLast(fits)
    ?? [...archiveWindow(messages as StoredMessage[])?.sparse?.recent?.notices.values() ?? []].findLast(fits) ?? null;
}

export function systemInstructionMessages(messages: StoredMessage[]): StoredMessage[] {
  return [...(archiveWindow(messages)?.sparse?.instructions ?? []),
    ...messages.filter(message => message.role === "system_instructions")];
}

/** Called only for a validated worker result (its content frozen), never for persisted JSON. Returns the proven hashes. */
export function adoptArchiveWindow(
  messages: StoredMessage[], window: Omit<ArchiveWindow, "headers">,
  hashes: Array<[number, string]>,
): ReadonlyMap<number, string> {
  const bound: ArchiveWindow = { ...window, headers: window.sparse ? [] : messages.slice(0, window.prefixSequence) };
  if (bound.sparse) {
    for (const message of bound.sparse.instructions) {
      freezeJson(message);
    }
    Object.freeze(bound.sparse.instructions);
    for (const message of bound.sparse.recent?.notices.values() ?? []) freezeJson(message);
    freezeJson(bound.sparse);
  }
  Object.freeze(bound.headers);
  freezeJson(bound.hashAnchor);
  Object.freeze(bound);
  for (let i = 0; i < bound.headers.length; i++) {
    const message = bound.headers[i];
    if (Array.isArray(message.content)) {
      for (const part of message.content) Object.freeze(part);
      Object.freeze(message.content);
    }
    freezeJson(message.metadata);
    freezeJson(message.contextCheckpoint);
    headers.set(message, { window: bound, sequence: i });
    Object.freeze(message);
  }
  return bindArchiveHashProof(messages, bound, hashes);
}

export function bindArchiveHashProof(
  messages: StoredMessage[], window: ArchiveWindow, hashes: Array<[number, string]>,
): ReadonlyMap<number, string> {
  if (messages.length < (window.sparse ? 0 : window.prefixSequence)
      || window.headers.some((header, i) => messages[i] !== header)) {
    throw new Error("Cannot bind a hash proof to changed archive references");
  }
  const previous = proofs.get(messages);
  const combined = new Map<number, string>();
  // A restored worker prefix can prove new tail cursors without recomputing all
  // historical user boundaries. Retain only still-bound immutable old proofs.
  if (previous && matchesCheckpointCovered(messages, previous, window)) {
    for (const [count, hash] of previous.hashes) if (count <= (window.hashAnchor?.historyCount ?? window.prefixHistoryCount)) combined.set(count, hash);
  }
  for (const [count, hash] of hashes) combined.set(count, hash);
  const saved = snapshot(messages);
  proofs.set(messages, { window, snapshot: saved, length: saved.length, historyCount: replayCount(window, saved), hashes: combined });
  return combined;
}

/** What a transcript gained since its proof: `from` is where hashing goes on, `added` what it has to cover. */
export interface ArchiveGrowth { from: ArchiveHashCursor; added: ArchiveProofSnapshot[] }

/** Null when nothing is proven yet, or a proven message changed: then all of it needs hashing. */
export function archiveGrowth(messages: StoredMessage[]): ArchiveGrowth | null {
  const proof = proofs.get(messages);
  if (!proof || proof.length > messages.length || !matches(messages, proof.snapshot, proof.length)) return null;
  const { window, length, historyCount } = proof;
  const position = length - (window.sparse ? 0 : window.prefixSequence);
  const hash = proof.hashes.get(historyCount);
  if (position < 0 || !hash) return null;
  const added = messages.slice(length);
  freezeReplayContent(added);
  return { from: { position, historyCount, hash }, added: snapshot(added) };
}

/** Bind the hashes of `growth.added`. False when the transcript is no longer the one it was taken from. */
export function extendArchiveHashProof(messages: StoredMessage[], { from, added }: ArchiveGrowth, hashes: Array<[number, string]>): boolean {
  const proof = proofs.get(messages);
  if (!proof || proof.historyCount !== from.historyCount || messages.length !== proof.length + added.length
      || !matches(messages, proof.snapshot, proof.length)
      || added.some((old, i) => !same(messages[proof.length + i], old))) return false;
  // Another copy grew past this point already: what it added is not ours.
  const shared = proof.snapshot.length === proof.length && !proof.hashes.has(from.historyCount + 1);
  const saved = shared ? proof.snapshot : proof.snapshot.slice(0, proof.length);
  const combined = shared ? proof.hashes : new Map([...proof.hashes].filter(([count]) => count <= from.historyCount));
  for (const old of added) saved.push(old);
  for (const [count, hash] of hashes) combined.set(count, hash);
  proofs.set(messages, {
    window: proof.window, snapshot: saved, length: saved.length, hashes: combined,
    historyCount: from.historyCount + added.filter(old => old.replay).length,
  });
  return true;
}

export function archiveProofSnapshot(messages: StoredMessage[]): ArchiveProofSnapshot[] {
  const proof = proofs.get(messages);
  if (proof?.window.hashAnchor && !matchesCheckpointCovered(messages, proof, proof.window)) {
    throw new Error("Checkpoint-covered conversation history was changed");
  }
  freezeReplayContent(messages);
  return snapshot(messages);
}

/** Explicit canonical rewrites may retire a checkpoint, never its row headers. */
export function forgetFullArchiveWindow(messages: StoredMessage[]): void {
  const window = archiveWindow(messages);
  if (window?.prefixSequence) throw new Error("Cannot rewrite an unmaterialized archive");
  proofs.delete(messages);
}

export function archiveProofSnapshotMatches(messages: StoredMessage[], saved: ArchiveProofSnapshot[]): boolean {
  return messages.length === saved.length && matches(messages, saved);
}

function currentProof(messages: StoredMessage[]): Proof | null {
  const proof = proofs.get(messages);
  return proof && messages.length === proof.length && matches(messages, proof.snapshot) ? proof : null;
}

export function archiveHashesAreCurrent(messages: StoredMessage[]): boolean {
  return currentProof(messages) !== null;
}

/** The replay edge of a transcript that is proven to its end; null for any other. */
export function provenReplayEdge(messages: StoredMessage[]): { historyCount: number; hash: string } | null {
  const proof = currentProof(messages);
  const hash = proof?.hashes.get(proof.historyCount);
  return proof && hash ? { historyCount: proof.historyCount, hash } : null;
}

/** Carry an already validated proof to a shallow prefix/copy, never changed content. */
export function inheritArchiveHashProof(from: StoredMessage[], to: StoredMessage[]): void {
  const proof = proofs.get(from);
  if (!proof) return;
  let same = from.length <= proof.length && to.length <= from.length && matches(from, proof.snapshot);
  for (let i = 0; same && i < to.length; i++) same = to[i] === from[i];
  if (!same) throw new Error("Cannot inherit a hash proof after transcript changes");
  proofs.set(to, { ...proof, length: to.length, historyCount: to.length === proof.length ? proof.historyCount : replayCount(proof.window, proof.snapshot, to.length) });
}

export function provenArchiveHashes(
  messages: StoredMessage[], counts: readonly number[],
): Map<number, string> | null {
  const window = archiveWindow(messages);
  if (!window) return null;
  const proof = proofs.get(messages);
  const maxCount = Math.max(0, ...counts);
  let through = 0, seen = window.sparse ? window.prefixHistoryCount : 0;
  while (through < messages.length && seen < maxCount) if (replay(messages[through++])) seen++;
  if (!proof || through > proof.length || !matches(messages, proof.snapshot, through)) {
    throw new Error("Conversation hash proof requires an off-thread refresh");
  }
  const result = new Map<number, string>();
  const historyCount = replayHistoryCount(messages);
  for (const count of counts) {
    if (!Number.isSafeInteger(count) || count < 0 || count > historyCount) {
      throw new Error(`Invalid archive prefix cursor ${count}/${historyCount}`);
    }
    const hash = proof.hashes.get(count);
    if (!hash) throw new Error(`Missing verified archive prefix hash at ${count}`);
    result.set(count, hash);
  }
  return result;
}

export function assertCanonicalMessage(message: StoredMessage): void {
  if (isArchivedMessage(message)) throw new Error("Refusing to persist or replay an archived row header");
}
