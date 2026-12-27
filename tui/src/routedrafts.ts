import type { ImageAttachment, MessageQuote, UserMessage } from "./messages";
import { DraftFile, type PromptDraftStoreOptions } from "./promptdrafts";

/** A local copy to review. Never part of the daemon queue or its replay log.
 * A null destination belongs to a blank chat on the specified daemon. */
type Drafts = Map<UserMessage, string | null>;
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

  save(): void {
    const drafts: SavedDraft[] = [];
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
