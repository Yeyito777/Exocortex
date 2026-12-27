/**
 * Request ids that let a daemon `error` be correlated with the command it
 * answers. The daemon echoes a command's reqId on every error it reports for
 * that command, so encoding the owning identity in the id lets state handlers
 * settle exactly the optimistic UI that command created.
 */

const TURN_PREFIX = "turn_";
const QUEUE_PREFIX = "queue_message:";
const UNQUEUE_PREFIX = "unqueue_message:";

/** Turn-starting commands (send/new/replay/compact) carry their pendingAI start time. */
export function turnRequestId(startedAt: number, sequence: number, directSendId?: string): string {
  return `${TURN_PREFIX}${startedAt}_${sequence}${directSendId ? "_" + directSendId : ""}`;
}

/** Modern send receipts distinguish two local prompts made in the same millisecond. */
export function turnRequestDirectSendId(reqId: string | undefined): string | undefined {
  return reqId?.startsWith(TURN_PREFIX) ? reqId.split("_")[3] : undefined;
}

/** The pendingAI start time a turn-starting command was issued for, if `reqId` is one. */
export function turnRequestStartedAt(reqId: string | undefined): number | null {
  if (!reqId?.startsWith(TURN_PREFIX)) return null;
  const startedAt = Number(reqId.slice(TURN_PREFIX.length).split("_")[0]);
  return Number.isFinite(startedAt) ? startedAt : null;
}

/** Stable across replays, so a reconnect retry answers to the same id. */
export function queueRequestId(queueId: string): string {
  return `${QUEUE_PREFIX}${queueId}`;
}

export function unqueueRequestId(queueId: string): string {
  return `${UNQUEUE_PREFIX}${queueId}`;
}

/** The optimistic queue entry a failed enqueue was for. */
export function queueIdFromRequestId(reqId: string | undefined): string | null {
  return reqId?.startsWith(QUEUE_PREFIX) ? reqId.slice(QUEUE_PREFIX.length) || null : null;
}

/** The queue entry a failed unqueue targeted. */
export function unqueueIdFromRequestId(reqId: string | undefined): string | null {
  return reqId?.startsWith(UNQUEUE_PREFIX) ? reqId.slice(UNQUEUE_PREFIX.length) || null : null;
}

const BTW_PREFIX = "btw:";

/** BTW mutations are replayed until settled; the id names the panel turn they drive. */
export function btwRequestId(mutation: "query" | "followup" | "close", sessionId = "", turnId = sessionId): string {
  return `${BTW_PREFIX}${mutation}:${sessionId}:${turnId}`;
}

export function btwTurnFromRequestId(reqId: string | undefined): { sessionId: string; turnId: string } | null {
  if (!reqId?.startsWith(BTW_PREFIX)) return null;
  const [mutation, sessionId, turnId] = reqId.slice(BTW_PREFIX.length).split(":");
  if ((mutation !== "query" && mutation !== "followup") || !sessionId || !turnId) return null;
  return { sessionId, turnId };
}

// Clone and undo/redo broadcast every restored row to every TUI. Only the
// process that asked should move its sidebar cursor, including for a batch.
const RESTORE_PREFIX = `restore_${crypto.randomUUID()}_`;

export function restoreRequestId(sequence: number): string {
  return RESTORE_PREFIX + sequence;
}

export function isLocalRestore(reqId: string | undefined): boolean {
  return reqId?.startsWith(RESTORE_PREFIX) === true;
}
