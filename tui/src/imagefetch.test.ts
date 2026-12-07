import { afterEach, describe, expect, test } from "bun:test";
import { createPreviewFetcher } from "./imagefetch";
import { configureInlineImages, inlineImagesInternalsForTest, setInlineImageCellSize, setInlineImageMode, type ImagePreviewRequest } from "./inlineimages";
import { prefetchViewerImage } from "./imagemodal";
import type { ImageDataEvent } from "./protocol";

const viewer: ImagePreviewRequest = { imageId: "a".repeat(64), format: "png", width: 1918, height: 1120 };
const event = (format: ImageDataEvent["format"], width = 1920, height = 1128): ImageDataEvent => ({
  type: "image_data", reqId: "r", imageId: viewer.imageId, format, width, height, base64: "QUJD",
});

describe("createPreviewFetcher", () => {
  test("over /ssh with ImageMagick the viewer asks for JPEG and converts it here, without shrinking it", async () => {
    const asked: object[] = [];
    const rendered: object[] = [];
    const fetch = createPreviewFetcher({
      getImage: async request => { asked.push(request); return event("jpeg"); },
      remote: () => true,
      decodesJpeg: () => true,
      render: async (base64, mediaType, request) => {
        rendered.push({ base64, mediaType, request });
        return { format: "png", width: 1920, height: 1128, base64: "UE5H" };
      },
    });
    expect(await fetch(viewer)).toEqual({ format: "png", width: 1920, height: 1128, base64: "UE5H" });
    expect(asked).toEqual([{ ...viewer, jpeg: true }]);
    expect(rendered).toEqual([{ base64: "QUJD", mediaType: "image/jpeg", request: { format: "png", width: 1920, height: 1920 } }]);
  });

  test("thumbnails, local daemons and machines without ImageMagick ask as before", async () => {
    for (const [request, remote, decodes] of [
      [{ ...viewer, purpose: "thumbnail" as const }, true, true],
      [viewer, false, true],
      [viewer, true, false],
    ] as const) {
      const asked: object[] = [];
      const fetch = createPreviewFetcher({
        getImage: async r => { asked.push(r); return event("png"); },
        remote: () => remote,
        decodesJpeg: () => decodes,
        render: async () => { throw new Error("not used"); },
      });
      expect(await fetch(request)).toEqual({ format: "png", width: 1920, height: 1128, base64: "QUJD" });
      expect(asked).toEqual([request]);
    }
  });
});

describe("prefetchViewerImage", () => {
  afterEach(() => inlineImagesInternalsForTest.reset());

  test("fetches the viewer's preview of the image the cursor rests on, not of ones it passes", async () => {
    const asked: ImagePreviewRequest[] = [];
    configureInlineImages({ fetch: async request => { asked.push(request); return { format: "png", width: 10, height: 10, base64: "UE5H" }; }, onChange: () => {} });
    setInlineImageMode("kitty");
    setInlineImageCellSize({ width: 10, height: 20 });
    const image = (id: string) => ({ imageId: id.repeat(64), width: 1920, height: 1080, mediaType: "image/png" as const, sizeBytes: 1000 });
    prefetchViewerImage(image("b"), 50, 200, { width: 10, height: 20 }, "kitty");
    prefetchViewerImage(image("c"), 50, 200, { width: 10, height: 20 }, "kitty");
    await Bun.sleep(400);
    expect(asked.map(request => request.imageId[0])).toEqual(["c"]);
    expect(asked[0].purpose).toBeUndefined();
    expect(asked[0].width).toBeGreaterThan(1000);
    // Staying on it fetches nothing more; leaving cancels.
    prefetchViewerImage(image("c"), 50, 200, { width: 10, height: 20 }, "kitty");
    prefetchViewerImage(image("d"), 50, 200, { width: 10, height: 20 }, "kitty");
    prefetchViewerImage(null, 50, 200, { width: 10, height: 20 }, "kitty");
    await Bun.sleep(400);
    expect(asked).toHaveLength(1);
  });
});
