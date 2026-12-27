import type { ImageAttachment, MessageQuote, UserMessage } from "./messages";
import type { RenderState } from "./state";
import { DraftFile, MAX_DRAFT_BYTES, PROMPT_DRAFT_WRITE_DELAY_MS, type PromptDraftStore, type PromptDraftStoreOptions } from "./promptdrafts";

/** A local copy to review. Never part of the daemon queue or its replay log.
 * A null destination belongs to a blank chat on the specified daemon. */
type Drafts = Map<UserMessage, string | null>;
type Prompt = Pick<RenderState, "inputBuffer" | "cursorPos" | "pendingImages" | "replyTarget">;
interface SavedDraft {
  route: string;
  convId: string | null;
  text: string;
  images?: ImageAttachment[];
  replyTo?: MessageQuote;
}

function readDrafts(raw: string): SavedDraft[] | null | undefined {
  try {
    const data = JSON.parse(raw);
    if (typeof data?.format === "number" && data.format > 1) return undefined;
    if (data?.format !== 1 || !Array.isArray(data.drafts)) return null;
    const drafts = data.drafts.filter((d: SavedDraft) => d && typeof d.route === "string"
      && (d.route === "local" || d.route.startsWith("ssh:"))
      && (d.convId === null || typeof d.convId === "string") && typeof d.text === "string"
      && (!d.images || (Array.isArray(d.images) && d.images.every(i => i && typeof i.base64 === "string"
        && typeof i.mediaType === "string" && typeof i.sizeBytes === "number")))
      && (!d.replyTo || (typeof d.replyTo.id === "string" && typeof d.replyTo.excerpt === "string"
        && (d.replyTo.author === "owner" || d.replyTo.author === "agent") && typeof d.replyTo.at === "number")));
    return drafts.length ? drafts : null;
  } catch {
    return null;
  }
}

export function unconfirmedNotice(route: string, count: number): string {
  const target = route === "local" ? "the local daemon" : route.slice(4);
  return count === 1 ? `1 message to ${target} wasn't confirmed. Kept.`
    : `${count} messages to ${target} weren't confirmed. Kept.`;
}

/** Unconfirmed messages left on a route and any recalled prompt still bound to one. */
export class RouteDraftStore {
  private readonly disk: DraftFile;
  private readonly writeDelayMs: number;
  private pendingSave?: ReturnType<typeof setTimeout>;
  private readonly routes = new Map<string, Drafts>();
  private recall?: { saved: SavedDraft; writing: boolean; needsOriginal: boolean };

  constructor(dir: string, options: PromptDraftStoreOptions = {}) {
    this.disk = new DraftFile(dir, options);
    this.writeDelayMs = options.writeDelayMs ?? PROMPT_DRAFT_WRITE_DELAY_MS;
    for (const { route, convId, text, images, replyTo } of this.disk.claim(readDrafts) ?? []) {
      this.forRoute(route).set({ role: "user", text, images,
        metadata: replyTo ? { startedAt: 0, endedAt: 0, model: "", tokens: 0, replyTo } : null }, convId);
    }
  }

  forRoute(route: string): Drafts {
    let drafts = this.routes.get(route);
    if (!drafts) this.routes.set(route, drafts = new Map());
    return drafts;
  }

  /** Ctrl-W removed this entry from the visible list. Keep its disk copy
   * through any other route saves until the prompt takes ownership. */
  recalled(route: string, convId: string | null, message: UserMessage): void {
    const { text, images, metadata } = message;
    const saved = { route, convId, text, images, replyTo: metadata?.replyTo };
    this.recall = { saved, writing: false,
      needsOriginal: !!images?.length || !!saved.replyTo || Buffer.byteLength(text) > MAX_DRAFT_BYTES };
  }

  observePrompt(prompt: PromptDraftStore, state: Prompt): void {
    const recall = this.recall;
    if (!recall || recall.writing) {
      prompt.observe(state.inputBuffer, state.cursorPos);
      return;
    }
    if (recall.needsOriginal && this.keepWithChat(recall.saved, state)) {
      prompt.observe("", 0);
      return;
    }
    recall.writing = true;
    prompt.saveNow(state.inputBuffer, state.cursorPos, () => {
      if (this.recall !== recall) return;
      this.recall = undefined;
      this.save();
    });
  }

  /** A plain prompt cannot hold attachments, a quote or a huge paste.
   * While any of that remains, keep its current caption in the same chat.
   * Clearing it or replacing the entire prompt ends the recall. */
  private keepWithChat(saved: SavedDraft, state: Prompt): boolean {
    const { text, images, replyTo } = saved;
    // A paste can still be in progress. Its temporary slot isn't a file.
    const ready = state.pendingImages.filter(image => "base64" in image);
    const sameImages = ready.length === (images?.length ?? 0) && ready.every((image, i) => image === images?.[i]);
    const quote = saved.convId ? state.replyTarget?.quote : undefined;
    if (state.inputBuffer === text && sameImages && (!saved.convId || quote === replyTo)) return true;
    const keptPhoto = images?.some(image => ready.includes(image));
    const keptReply = replyTo && quote === replyTo;
    if (!keptPhoto && !keptReply && Buffer.byteLength(state.inputBuffer) <= MAX_DRAFT_BYTES) return false;
    saved.text = state.inputBuffer;
    saved.images = ready.length ? ready : undefined;
    saved.replyTo = quote;
    this.pendingSave ??= setTimeout(() => this.save(), this.writeDelayMs);
    return true;
  }

  save(): void {
    if (this.pendingSave) clearTimeout(this.pendingSave);
    this.pendingSave = undefined;
    const drafts: SavedDraft[] = this.recall ? [this.recall.saved] : [];
    for (const [route, entries] of this.routes) {
      for (const [{ text, images, metadata }, convId] of entries) {
        drafts.push({ route, convId, text, images, replyTo: metadata?.replyTo });
      }
    }
    this.disk.file.save(drafts.length ? JSON.stringify({ format: 1, drafts }) : null);
  }

  flushSync(): void {
    if (this.pendingSave) this.save();
    this.disk.file.flushSync();
  }
}
