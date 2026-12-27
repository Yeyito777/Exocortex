import type { ImageAttachment, MessageQuote, UserMessage } from "./messages";
import type { RenderState } from "./state";
import { DraftFile, MAX_DRAFT_BYTES, type PromptDraftStore, type PromptDraftStoreOptions } from "./promptdrafts";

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

/** Mutated only at an explicit route change or an explicit recall. */
export class RouteDraftStore {
  private readonly disk: DraftFile;
  private readonly routes = new Map<string, Drafts>();
  private recall?: { saved: SavedDraft; writing: boolean; needsOriginal: boolean };

  constructor(dir: string, options: PromptDraftStoreOptions = {}) {
    this.disk = new DraftFile(dir, options);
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
    const { text, images, replyTo } = recall.saved;
    // An ordinary prompt file cannot hold photos, replies or a huge paste.
    // Leave an untouched one in its original chat on a crash or restart.
    if (recall.needsOriginal && state.inputBuffer === text
      && state.pendingImages.length === (images?.length ?? 0) && state.pendingImages.every((image, i) => image === images?.[i])
      && (!recall.saved.convId || state.replyTarget?.quote === replyTo)) {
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

  save(): void {
    const drafts: SavedDraft[] = this.recall ? [this.recall.saved] : [];
    for (const [route, entries] of this.routes) {
      for (const [{ text, images, metadata }, convId] of entries) {
        drafts.push({ route, convId, text, images, replyTo: metadata?.replyTo });
      }
    }
    this.disk.file.save(drafts.length ? JSON.stringify({ format: 1, drafts }) : null);
  }

  flushSync(): void {
    this.disk.file.flushSync();
  }
}
