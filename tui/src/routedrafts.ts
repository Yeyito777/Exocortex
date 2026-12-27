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
  private canClaim = true;
  private readonly files = new Map<string, DraftFile>();
  private readonly routeFiles = new Map<string, DraftFile>();
  private readonly owner = new WeakMap<UserMessage | SavedDraft, DraftFile>();
  private readonly writeDelayMs: number;
  private pendingSave?: ReturnType<typeof setTimeout>;
  private readonly routes = new Map<string, Drafts>();
  private recall?: SavedDraft;

  constructor(private readonly dir: string, private readonly options: PromptDraftStoreOptions = {}) {
    this.disk = new DraftFile(dir, options);
    this.writeDelayMs = options.writeDelayMs ?? PROMPT_DRAFT_WRITE_DELAY_MS;
  }

  private entries(route: string): Drafts {
    let drafts = this.routes.get(route);
    if (!drafts) this.routes.set(route, drafts = new Map());
    return drafts;
  }

  forRoute(route: string): Drafts {
    const known = this.routes.get(route);
    if (known) return known;
    if (!this.canClaim) return this.entries(route);
    // Take the newest file for the daemon being opened. Leave unrelated
    // windows' drafts available to their own TUIs. If we later switch to a
    // second orphan, keep both files independent even through another crash.
    const disk = this.files.size ? new DraftFile(this.dir, this.options) : this.disk;
    const drafts = disk.claim(raw => {
      const saved = readDrafts(raw);
      return !saved || saved.some(row => row.route === route) ? saved : undefined;
    }, this.files);
    this.canClaim = disk.otherOrphans;
    if (drafts) {
      this.files.set(disk.file.path, disk);
      for (const draft of drafts) this.restore(draft, disk);
    }
    return this.entries(route);
  }

  private restore({ route, convId, text, images, replyTo }: SavedDraft, disk: DraftFile): UserMessage {
    const message: UserMessage = { role: "user", text, images,
      metadata: replyTo ? { startedAt: 0, endedAt: 0, model: "", tokens: 0, replyTo } : null };
    // Keep later messages for this daemon in the same file. A fresh
    // window only claims the first matching file when it opens the route.
    if (!this.routeFiles.has(route)) this.routeFiles.set(route, disk);
    this.owner.set(message, disk);
    this.entries(route).set(message, convId);
    return message;
  }

  private fileFor(route: string, message: UserMessage): DraftFile {
    return this.owner.get(message) ?? this.routeFiles.get(route) ?? this.disk;
  }

  /** A second Ctrl-W replaced the recalled draft. Keep the first one,
   * including edits and attachments, in its original chat. A refused
   * pullback can still return that same copy to the prompt. */
  putBackRecall(): (() => boolean) | undefined {
    const prior = this.recall;
    if (!prior) return;
    this.recall = undefined;
    const message = this.restore(prior, this.owner.get(prior)!);
    return () => {
      if (this.recall || !this.entries(prior.route).delete(message)) return false;
      this.recall = prior;
      return true;
    };
  }

  /** Ctrl-W moves this entry into the prompt. Keep its saved copy bound
   * to that chat until cleared or sent, even when it contains only text.
   * A normal prompt file would open on whichever daemon starts next. */
  recalled(route: string, convId: string | null, message: UserMessage): void {
    const { text, images, metadata } = message;
    this.recall = { route, convId, text, images, replyTo: metadata?.replyTo };
    this.owner.set(this.recall, this.fileFor(route, message));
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
    this.files.set(this.disk.file.path, this.disk);
    const byFile = new Map<DraftFile, SavedDraft[]>();
    for (const file of this.files.values()) byFile.set(file, []);
    if (this.recall) byFile.get(this.owner.get(this.recall)!)!.push(this.recall);
    for (const [route, entries] of this.routes) {
      for (const [message, convId] of entries) {
        const { text, images, metadata } = message;
        byFile.get(this.fileFor(route, message))!.push({ route, convId, text, images, replyTo: metadata?.replyTo });
      }
    }
    for (const [disk, drafts] of byFile) {
      disk.file.save(drafts.length ? JSON.stringify({ format: 1, drafts }) : null);
    }
  }

  flushSync(): void {
    if (this.pendingSave) this.save();
    for (const disk of this.files.values()) disk.file.flushSync();
  }
}
