import { log } from "../log";
import type { ConversationBtw } from "../messages";
import {
  BTW_PERSIST_DEBOUNCE_MS,
  BTW_PERSIST_RETRY_MS,
  BTW_RESTART_ERROR,
} from "./constants";
import type { BtwPersistenceDependencies } from "./types";
import { cloneBtw, ensureConversationBtwTurns, syncConversationBtwFromTurn } from "./blocks";

// Keep the plain id too so older daemons still suppress the replay.
const refusedId = (id: string) => `btw:refused:${id}`;

/** Committed panels and receipts. A writer can still be deciding whether
 * to accept a replacement while the previous session streams. */
export class BtwStateStore {
  private readonly states: Map<string, ConversationBtw>;
  private readonly seenSessionIds: Map<string, Set<string>>;
  private readonly changing = new Map<string, { removed: boolean }>();
  private readonly dirty = new Set<string>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(private readonly dependencies: BtwPersistenceDependencies) {
    const persisted = dependencies.loadConversationBtwState();
    this.states = new Map(
      [...persisted.btws].map(([convId, btw]) => [convId, cloneBtw(btw)]),
    );
    this.seenSessionIds = new Map(
      [...persisted.seenSessionIds].map(([convId, ids]) => [convId, new Set(ids)]),
    );
    this.recoverInterruptedSessions();
  }

  get(convId: string): ConversationBtw | undefined {
    return this.states.get(convId);
  }

  getSnapshot(convId: string): ConversationBtw | null {
    const btw = this.states.get(convId);
    return btw ? cloneBtw(btw) : null;
  }

  remove(convId: string): void {
    const pending = this.changing.get(convId);
    if (pending) pending.removed = true;
    if (this.states.delete(convId) || pending) this.persistNow(convId);
  }

  hasSeen(convId: string, sessionId: string): boolean {
    return this.seenSessionIds.get(convId)?.has(sessionId) ?? false;
  }

  wasRefused(convId: string, id: string): boolean {
    return this.hasSeen(convId, refusedId(id));
  }

  /** Persist a command before publishing it. Undefined leaves this panel
   * unchanged, null closes it. Only a client replay can retry a refusal. */
  async commit(convId: string, id: string, panel?: ConversationBtw | null, refused = false): Promise<boolean> {
    const change = { removed: false };
    const added = refused ? [id, refusedId(id)] : [id];
    this.changing.set(convId, change);
    try {
      if (this.dependencies.writeChange) {
        await this.dependencies.writeChange(convId, panel, added);
      } else {
        const btws = new Map(this.states);
        if (panel === null) btws.delete(convId);
        else if (panel) btws.set(convId, panel);
        const seenSessionIds = new Map(this.seenSessionIds);
        seenSessionIds.set(convId, new Set([...(seenSessionIds.get(convId) ?? []), ...added]));
        this.dependencies.saveConversationBtwState({ btws, seenSessionIds });
      }
      const seen = this.seenSessionIds.get(convId) ?? new Set<string>();
      for (const receipt of added) seen.add(receipt);
      this.seenSessionIds.set(convId, seen);
      if (change.removed) return false;
      if (panel !== undefined) {
        this.dirty.delete(convId);
        if (panel) this.states.set(convId, panel);
        else this.states.delete(convId);
      }
      return !this.disposed;
    } catch (error) {
      log("error", `btw: could not save mutation: ${error}`);
      return false;
    } finally {
      this.changing.delete(convId);
      // Deletion wins even if the pending proposal created a panel. A
      // refused replacement leaves any live progress on the old panel.
      if (this.dirty.has(convId)) this.flush();
    }
  }

  persistSoon(convId: string): void {
    this.dirty.add(convId);
    this.schedule(BTW_PERSIST_DEBOUNCE_MS);
  }

  private schedule(delay: number): void {
    if (this.persistTimer || this.disposed) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.flush();
    }, delay);
    this.persistTimer.unref?.();
  }

  persistNow(convId: string): void {
    this.dirty.add(convId);
    this.flush();
  }

  dispose(): void {
    this.disposed = true;
    this.flush();
  }

  private recoverInterruptedSessions(): void {
    const recoveredAt = Date.now();
    for (const [convId, btw] of this.states) {
      if (!this.hasSeen(convId, btw.sessionId)) {
        const seen = this.seenSessionIds.get(convId) ?? new Set<string>();
        seen.add(btw.sessionId);
        this.seenSessionIds.set(convId, seen);
        this.dirty.add(convId);
      }
      if (btw.phase !== "running") continue;
      const latest = ensureConversationBtwTurns(btw).at(-1)!;
      latest.phase = "error";
      latest.status = BTW_RESTART_ERROR;
      latest.endedAt = recoveredAt;
      syncConversationBtwFromTurn(btw, latest);
      this.dirty.add(convId);
    }
    this.flush();
  }

  /** Only previously committed state may be retried. A late refusal must
   * retry the current panel, never put a closed or replaced one back. */
  private flush(): void {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = null;
    if (!this.dirty.size) return;
    const retry = (error: unknown) => {
      log("error", `btw: could not save progress: ${error}`);
      this.schedule(BTW_PERSIST_RETRY_MS);
    };
    const write = this.dependencies.writeChange;
    if (!write) {
      try {
        this.dependencies.saveConversationBtwState({ btws: this.states, seenSessionIds: this.seenSessionIds });
        this.dirty.clear();
      } catch (error) { retry(error); }
      return;
    }
    for (const id of this.dirty) {
      if (this.changing.has(id)) continue;
      this.dirty.delete(id);
      const panel = this.states.get(id);
      void write(id, panel ?? null, panel ? [panel.sessionId] : []).catch(error => {
        this.dirty.add(id);
        retry(error);
      });
    }
  }
}
