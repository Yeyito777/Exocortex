import { imageIdForBytes } from "@exocortex/shared/image-sniff";
import type { ImageAttachment } from "./messages";

const attachmentIds = new WeakMap<ImageAttachment, string | null>();

export function attachmentImageId(image: ImageAttachment): string | null {
  if (image.imageId) return image.imageId;
  let id = attachmentIds.get(image);
  if (id === undefined) {
    // Older history projections carry bytes but no id; recent entries do.
    id = image.base64 ? imageIdForBytes(Buffer.from(image.base64, "base64")) : null;
    attachmentIds.set(image, id);
  }
  return id;
}

/** Match the same ordered photos whether the echo carries bytes or only ids. */
export function sameAttachments(left: readonly ImageAttachment[] = [], right: readonly ImageAttachment[] = []): boolean {
  if (left.length !== right.length) return false;
  return left.every((image, i) => {
    const other = right[i]!;
    if (image.mediaType !== other.mediaType) return false;
    if (image.base64 && other.base64) return image.base64 === other.base64;
    const id = attachmentImageId(image);
    return id !== null && id === attachmentImageId(other);
  });
}
