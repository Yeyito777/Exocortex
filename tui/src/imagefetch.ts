/**
 * Image previews from the daemon (docs/inline-images.md, "Previews").
 *
 * Over /ssh the daemon's uplink is the slow part, and a full-size PNG of a
 * photo is about five times its JPEG. So with ImageMagick here, the viewer
 * asks for a JPEG source as JPEG (`jpeg: true`) and turns it into the PNG
 * the terminal draws on this machine.
 */

import type { ImageDataEvent } from "./protocol";
import type { ImagePreviewFetcher, ImagePreviewRequest } from "./inlineimages";
import { renderLocalPreview } from "./localpreview";

export interface PreviewFetcherDependencies {
  getImage(request: ImagePreviewRequest & { jpeg?: boolean }): Promise<ImageDataEvent>;
  /** The daemon is across /ssh. */
  remote(): boolean;
  /** This machine can turn a JPEG into PNG with its orientation applied (ImageMagick). */
  decodesJpeg?: () => boolean;
  render?: typeof renderLocalPreview;
}

let magick: boolean | null = null;
const hasMagick = () => magick ??= Bun.which("magick") !== null;

export function createPreviewFetcher(deps: PreviewFetcherDependencies): ImagePreviewFetcher {
  const decodes = deps.decodesJpeg ?? hasMagick;
  const render = deps.render ?? renderLocalPreview;
  return async request => {
    const jpeg = request.format === "png" && request.purpose !== "thumbnail" && deps.remote() && decodes();
    const data = await deps.getImage(jpeg ? { ...request, jpeg: true } : request);
    if (data.format !== "jpeg") return { format: data.format, width: data.width, height: data.height, base64: data.base64 };
    // A JPEG that nearly fits comes as it is: keep its size (the terminal scales the rest).
    return render(data.base64, "image/jpeg", {
      format: "png",
      width: Math.max(request.width, data.width, data.height),
      height: Math.max(request.height, data.width, data.height),
    }, { quantize: false });
  };
}
