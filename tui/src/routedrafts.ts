import type { ImageAttachment, MessageQuote, UserMessage } from "./messages";
import type { RenderState } from "./state";
import { DraftFile, PROMPT_DRAFT_WRITE_DELAY_MS, type PromptDraftStore, type PromptDraftStoreOptions } from "./promptdrafts";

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
  private recall?: SavedDraft;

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

  /** Ctrl-W moves this entry into the prompt. Keep its saved copy bound
   * to that chat until cleared or sent, even when it contains only text.
   * A normal prompt file would open on whichever daemon starts next. */
  recalled(route: string, convId: string | null, message: UserMessage): void {
    const { text, images, metadata } = message;
    this.recall = { route, convId, text, images, replyTo: metadata?.replyTo };
  }

  /** A send can clear the buffer and a new paste fill it before we paint. */
  finishIfCleared(state: Prompt): void {
    if (!this.recall || state.inputBuffer || state.pendingImages.length) return;
    if (this.recall.convId && state.replyTarget?.convId === this.recall.convId) return;
    this.recall = undefined;
    this.save();
  }

  observePrompt(prompt: PromptDraftStore, state: Prompt): void {
    this.finishIfCleared(state);
    const saved = this.recall;
    if (!saved) {
      prompt.observe(state.inputBuffer, state.cursorPos);
      return;
    }
    prompt.observe("", 0);
    const quote = saved.convId && state.replyTarget?.convId === saved.convId ? state.replyTarget.quote : undefined;
    // A paste can still be in progress. Its temporary slot isn't a file.
    const ready = state.pendingImages.filter(image => "base64" in image);
    if (saved.text === state.inputBuffer && saved.replyTo === quote
        && ready.length === (saved.images?.length ?? 0) && ready.every((image, i) => image === saved.images?.[i])) return;
    saved.text = state.inputBuffer;
    saved.images = ready.length ? ready : undefined;
    saved.replyTo = quote;
    this.pendingSave ??= setTimeout(() => this.save(), this.writeDelayMs);
  }

  save(): void {
    if (this.pendingSave) clearTimeout(this.pendingSave);
    this.pendingSave = undefined;
    const drafts: SavedDraft[] = this.recall ? [this.recall] : [];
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
