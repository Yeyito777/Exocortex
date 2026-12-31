import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import {
  configureInlineImages,
  fitImageBox,
  imageCaption,
  inlineImageGeneration,
  inlineImagesInternalsForTest,
  kittyPreview,
  kittyThumbnail,
  renderHalfBlockRows,
  renderInlineImage,
  setInlineImageCellSize,
  setInlineImageMode,
  inlineImagesActive,
  sourceFromAttachment,
  sourceFromRef,
  type ImagePreviewRequest,
  type InlineImageSource,
} from "./inlineimages";
import { stripAnsi } from "./historycursor";

const source: InlineImageSource = { imageId: "a".repeat(64), width: 800, height: 400, mediaType: "image/png", sizeBytes: 90_000, name: "chart.png" };

beforeEach(() => inlineImagesInternalsForTest.reset());
afterEach(() => {
  inlineImagesInternalsForTest.reset();
  jest.useRealTimers();
});

describe("layout", () => {
  test("fits within the box and keeps the aspect ratio in cells", () => {
    // 800×400 into 40×30 cells of 10×20 px: width bound → 40 cols × 10 rows.
    expect(fitImageBox(source, 40, 30, { width: 10, height: 20 })).toEqual({ cols: 40, rows: 10 });
    // Height bound.
    expect(fitImageBox({ width: 400, height: 800 }, 40, 10, { width: 10, height: 20 })).toEqual({ cols: 10, rows: 10 });
  });

  test("never enlarges small images", () => {
    expect(fitImageBox({ width: 32, height: 32 }, 80, 30, { width: 8, height: 16 })).toEqual({ cols: 4, rows: 2 });
    expect(fitImageBox({ width: 1, height: 1 }, 80, 30, { width: 8, height: 16 })).toEqual({ cols: 1, rows: 1 });
  });
});

describe("sources", () => {
  test("refs and pasted images share one shape", () => {
    expect(sourceFromRef({ id: "b".repeat(64), mediaType: "image/jpeg", width: 10, height: 20, sizeBytes: 5, name: "x.jpg" }))
      .toEqual({ imageId: "b".repeat(64), width: 10, height: 20, mediaType: "image/jpeg", sizeBytes: 5, name: "x.jpg" });
    expect(sourceFromAttachment({ mediaType: "image/png", base64: "", sizeBytes: 5, imageId: "c".repeat(64), width: 3, height: 4 }, null))
      .toEqual({ imageId: "c".repeat(64), width: 3, height: 4, mediaType: "image/png", sizeBytes: 5 });
  });

  test("a local echo gets its id and size from its own bytes", () => {
    // 2×1 PNG header (IHDR only is enough for sizing).
    const png = Buffer.from("89504e470d0a1a0a0000000d494844520000000200000001080600000000000000", "hex");
    const echo = sourceFromAttachment({ mediaType: "image/png", base64: png.toString("base64"), sizeBytes: png.length }, "conv");
    expect(echo).toMatchObject({ width: 2, height: 1, convId: "conv" });
    expect(echo?.imageId).toMatch(/^[0-9a-f]{64}$/);
    expect(sourceFromAttachment({ mediaType: "image/png", base64: "", sizeBytes: 0 }, null)).toBeNull();
  });

  test("captions name, size, and bytes", () => {
    expect(imageCaption(source)).toBe("chart.png · 800×400 · 88 KB");
  });
});

describe("previews", () => {
  test("a local echo renders from its own bytes without asking the daemon", async () => {
    const daemonRequests: ImagePreviewRequest[] = [];
    const local: Array<{ mediaType: string; request: ImagePreviewRequest }> = [];
    configureInlineImages({
      fetch: async request => { daemonRequests.push(request); throw new Error("must not reach the daemon"); },
      renderLocal: async (_base64, mediaType, request) => {
        local.push({ mediaType, request });
        return { format: "png", width: 200, height: 432, base64: "UE5H" };
      },
      onChange: () => {},
    });
    setInlineImageCellSize({ width: 10, height: 20 });
    const echo: InlineImageSource = { ...source, mediaType: "image/jpeg", width: 1179, height: 2556, localBase64: "/9j/" };
    expect(kittyPreview(echo, { cols: 20, rows: 22 }).phase).toBe("loading");
    await Bun.sleep(0);
    expect(local).toEqual([{ mediaType: "image/jpeg", request: { imageId: source.imageId, format: "png", width: 200, height: 440 } }]);
    expect(daemonRequests).toEqual([]);
    expect(kittyPreview(echo, { cols: 20, rows: 22 }).phase).toBe("ready");
  });

  test("the daemon renders what the TUI cannot", async () => {
    const daemonRequests: ImagePreviewRequest[] = [];
    configureInlineImages({
      fetch: async request => { daemonRequests.push(request); return { format: "png", width: 200, height: 432, base64: "UE5H" }; },
      renderLocal: async () => { throw new Error("no local image renderer"); },
      onChange: () => {},
    });
    setInlineImageCellSize({ width: 10, height: 20 });
    const echo: InlineImageSource = { ...source, mediaType: "image/jpeg", width: 1179, height: 2556, localBase64: "/9j/" };
    kittyPreview(echo, { cols: 20, rows: 22 });
    await Bun.sleep(0);
    await Bun.sleep(0);
    expect(daemonRequests).toHaveLength(1);
    expect(kittyPreview(echo, { cols: 20, rows: 22 }).phase).toBe("ready");
  });

  test("fetch once at the drawn pixel size and notify when ready", async () => {
    const requests: ImagePreviewRequest[] = [];
    let changes = 0;
    configureInlineImages({
      fetch: async request => { requests.push(request); return { format: "png", width: 400, height: 200, base64: "UE5H" }; },
      onChange: () => { changes++; },
    });
    setInlineImageCellSize({ width: 10, height: 20 });
    expect(kittyPreview(source, { cols: 40, rows: 10 })).toEqual({ phase: "loading" });
    expect(kittyPreview(source, { cols: 40, rows: 10 })).toEqual({ phase: "loading" });
    await Bun.sleep(0);
    expect(requests).toEqual([{ imageId: source.imageId, format: "png", width: 400, height: 200 }]);
    const ready = kittyPreview(source, { cols: 40, rows: 10 });
    expect(ready.phase).toBe("ready");
    if (ready.phase === "ready") expect(ready.value).toMatchObject({ base64: "UE5H", pixelWidth: 400, pixelHeight: 200 });
    expect(changes).toBeGreaterThan(0);
  });

  test("errors surface and are retried later rather than every frame", async () => {
    let calls = 0;
    configureInlineImages({ fetch: async () => { calls++; throw new Error("image not found"); }, onChange: () => {} });
    kittyPreview(source, { cols: 4, rows: 2 });
    await Bun.sleep(0);
    expect(kittyPreview(source, { cols: 4, rows: 2 })).toEqual({ phase: "error", error: "image not found" });
    expect(calls).toBe(1);
  });
});

describe("pasted images", () => {
  const pasted: InlineImageSource = { ...source, convId: "conv", localBase64: "iVBORw0KGgo=" };

  test("a PNG already in hand goes to Kitty as is; other formats and the fallback fetch a preview", async () => {
    const requests: ImagePreviewRequest[] = [];
    configureInlineImages({
      fetch: async request => { requests.push(request); return { format: "png", width: 10, height: 5, base64: "UE5H" }; },
      onChange: () => {},
    });
    // 800×400 into 100×25 cells of 8×16 px: drawn at its own size.
    const local = kittyPreview(pasted, { cols: 100, rows: 25 });
    expect(local.phase).toBe("ready");
    if (local.phase === "ready") expect(local.value).toMatchObject({ base64: pasted.localBase64, pixelWidth: 800, pixelHeight: 400 });
    expect(kittyPreview({ ...pasted, mediaType: "image/jpeg" }, { cols: 100, rows: 25 })).toEqual({ phase: "loading" });
    await Bun.sleep(0);
    expect(requests).toHaveLength(1);
  });

  test("a full-resolution paste is not sent to the terminal for a much smaller box", async () => {
    const requests: ImagePreviewRequest[] = [];
    configureInlineImages({
      fetch: async request => { requests.push(request); return { format: "png", width: 320, height: 160, base64: "UE5H" }; },
      onChange: () => {},
    });
    // 800×400 behind 40×10 cells (320×160 px) would make the terminal decode six times the pixels it draws.
    expect(kittyPreview(pasted, { cols: 40, rows: 10 })).toEqual({ phase: "loading" });
    await Bun.sleep(0);
    expect(requests).toEqual([{ imageId: pasted.imageId, convId: "conv", format: "png", width: 320, height: 160 }]);
    // Larger than a Kitty terminal accepts: always a preview.
    const huge = { ...pasted, width: 9000, height: 100 };
    expect(kittyPreview(huge, { cols: 512, rows: 100 })).toEqual({ phase: "loading" });
  });

  test("a sent PNG drawn from its bytes still draws, with no fetch, once history drops them", async () => {
    const requests: ImagePreviewRequest[] = [];
    configureInlineImages({
      fetch: async request => { requests.push(request); return { format: "png", width: 10, height: 5, base64: "UE5H" }; },
      onChange: () => {},
    });
    // Small enough for its thumbnail box (56×12 cells of 8×16 px) to take it as is.
    const echo = { ...pasted, width: 400, height: 200 };
    const sent = kittyThumbnail(echo);
    expect(sent.phase).toBe("ready");
    // History (a reopen, the turn's end) carries a large paste as its id and size only.
    const { localBase64: _, ...fromHistory } = echo;
    expect(kittyThumbnail(fromHistory)).toEqual(sent);
    await Bun.sleep(0);
    expect(requests).toHaveLength(0);
    // Bytes no longer kept (evicted, a restarted TUI): the daemon is asked as before.
    inlineImagesInternalsForTest.reset();
    configureInlineImages({ fetch: async request => { requests.push(request); return { format: "png", width: 10, height: 5, base64: "UE5H" }; }, onChange: () => {} });
    expect(kittyThumbnail(fromHistory)).toEqual({ phase: "loading" });
    await Bun.sleep(0);
    expect(requests).toHaveLength(1);
  });

  test.each(["local bytes", "conversation"])("a missing attachment can be recovered from a paste with %s", async via => {
    const box = { cols: 4, rows: 2 };
    const preview = { format: "png" as const, width: 32, height: 16, base64: "UE5H" };
    const requests: ImagePreviewRequest[] = [];
    let settled = Promise.withResolvers<void>();
    configureInlineImages({
      fetch: async request => {
        requests.push(request);
        if (request.convId) return preview;
        throw new Error("get_image: image not found");
      },
      renderLocal: async () => preview,
      onChange: () => settled.resolve(),
    });
    kittyPreview(source, box);
    await settled.promise;
    expect(kittyPreview(source, box).phase).toBe("error");
    const available = via === "local bytes" ? pasted : { ...source, convId: "conv" };
    settled = Promise.withResolvers<void>();
    expect(kittyPreview(available, box).phase).toBe("loading");
    await settled.promise;
    expect(kittyPreview(source, box).phase).toBe("ready");
    expect(requests.map(r => r.convId)).toEqual(via === "local bytes" ? [undefined] : [undefined, "conv"]);
  });

  test("alternating paste and attachment views cannot restart failed renders every frame", async () => {
    let calls = 0;
    let settled = Promise.withResolvers<void>();
    configureInlineImages({
      fetch: async () => { calls++; throw new Error("bad image"); },
      renderLocal: async () => { throw new Error("no renderer"); },
      onChange: () => settled.resolve(),
    });
    const box = { cols: 4, rows: 2 };
    kittyPreview(source, box);
    await settled.promise;
    settled = Promise.withResolvers<void>();
    expect(kittyPreview(pasted, box).phase).toBe("loading");
    await settled.promise;
    for (const image of [source, pasted, source, pasted]) expect(kittyPreview(image, box).phase).toBe("error");
    expect(calls).toBe(2);
  });

  test("permanent errors are not retried", async () => {
    jest.useFakeTimers();
    let calls = 0;
    const settled = Promise.withResolvers<void>();
    configureInlineImages({ fetch: async () => { calls++; throw new Error("get_image: inline images are disabled on this daemon"); }, onChange: settled.resolve });
    const { localBase64: _, ...remote } = pasted;
    kittyPreview(remote, { cols: 4, rows: 2 });
    await settled.promise;
    jest.advanceTimersByTime(60_000);
    expect(kittyPreview(remote, { cols: 4, rows: 2 })).toMatchObject({ phase: "error" });
    expect(calls).toBe(1);
  });
});

describe("half-block fallback", () => {
  test("upper pixel is the foreground, lower the background, alpha blended over the app background", () => {
    // 1×2: opaque red over transparent.
    const rows = renderHalfBlockRows({ width: 1, height: 2, data: Buffer.from([255, 0, 0, 255, 0, 255, 0, 0]) }, [0, 0, 10], "truecolor");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("▀");
    expect(stripAnsi(rows[0])).toBe("▀");
    expect(rows[0]).toMatch(/38;2;255;0;0m/);
    expect(rows[0]).toMatch(/48;2;0;0;10m/);
  });
});

describe("renderInlineImage", () => {
  const box = { cols: 20, rows: 5 };

  test("reserves the same rows in every mode, with no caption, so layout never shifts", async () => {
    configureInlineImages({
      fetch: async request => request.format === "png"
        ? { format: "png", width: 160, height: 80, base64: "UE5H" }
        : { format: "rgba", width: request.width, height: request.height, base64: Buffer.alloc(request.width * request.height * 4, 200).toString("base64") },
      onChange: () => {},
    });
    const owner = {};
    for (const mode of ["pending", "kitty", "halfblock"] as const) {
      setInlineImageMode(mode);
      const before = renderInlineImage(source, box, 2, owner, 0);
      expect(before.lines).toHaveLength(5);
      await Bun.sleep(0);
      const after = renderInlineImage(source, box, 2, owner, 0);
      expect(after.lines).toHaveLength(5);
      expect(after.lines.some(line => line.includes("800×400"))).toBe(false);
      // A yank of the image still says what it is.
      expect(after.copy[0]).toBe("[image: chart.png · 800×400 · 88 KB]");
      expect(after.layout).toMatchObject({ col: 2, cols: 20, rows: 5 });
    }
  });

  test("kitty rows stay blank once ready; the fallback draws pixels; pending explains", async () => {
    configureInlineImages({
      fetch: async request => request.format === "png"
        ? { format: "png", width: 160, height: 80, base64: "UE5H" }
        : { format: "rgba", width: request.width, height: request.height, base64: Buffer.alloc(request.width * request.height * 4, 200).toString("base64") },
      onChange: () => {},
    });
    expect(stripAnsi(renderInlineImage(source, box, 2, {}, 0).lines[0])).toBe("  loading image…");

    setInlineImageMode("kitty");
    renderInlineImage(source, box, 2, {}, 0);
    await Bun.sleep(0);
    expect(renderInlineImage(source, box, 2, {}, 0).lines.slice(0, 5)).toEqual(["", "", "", "", ""]);

    setInlineImageMode("halfblock");
    renderInlineImage(source, box, 2, {}, 0);
    await Bun.sleep(0);
    const drawn = renderInlineImage(source, box, 2, {}, 0).lines;
    expect(stripAnsi(drawn[0])).toBe(`  ${"▀".repeat(20)}`);
  });

  test("mode and cell-size changes bump the render generation", () => {
    const start = inlineImageGeneration();
    setInlineImageMode("kitty");
    setInlineImageMode("kitty");
    setInlineImageCellSize({ width: 9, height: 18 });
    expect(inlineImageGeneration()).toBe(start + 2);
  });
});

test("images follow no daemon flag: a bootstrap without one and an SSH switch keep them on", async () => {
  const { handleToolsAvailable } = await import("./events/provider");
  const { handleEvent } = await import("./events");
  const { createInitialState } = await import("./state");
  inlineImagesInternalsForTest.reset();
  const state = createInitialState();
  handleToolsAvailable({ type: "tools_available", providers: [], tools: [], authByProvider: {} as never, authInfoByProvider: {} as never }, state);
  expect(inlineImagesActive()).toBe(true);
  handleEvent({ type: "ssh_status", state: "connected", switched: true, mode: "remote", alias: "kitsune", message: "" } as never, state, {} as never);
  expect(inlineImagesActive()).toBe(true);
  // EXOCORTEX_TUI_IMAGES=off still wins locally.
  setInlineImageMode("off");
  expect(inlineImagesActive()).toBe(false);
});

test("switching endpoint discards old preview work before it reaches the new daemon or disk", async () => {
  const { handleEvent } = await import("./events");
  const { createInitialState } = await import("./state");
  const gate = Promise.withResolvers<void>();
  const saved: string[] = [];
  const sent: string[] = [];
  const disk = { get: async () => null, put: (key: string) => { saved.push(key); } };
  let switched = false;
  const preview = { format: "png" as const, width: 1, height: 1, base64: "UE5H" };
  configureInlineImages({
    disk: () => switched ? disk : null,
    renderLocal: async (_data, _type, request) => {
      await gate.promise;
      if (request.imageId === "old-0") throw new Error("local preview failed");
      return preview;
    },
    fetch: async request => { sent.push(request.imageId); return preview; },
    onChange: () => {},
  });
  const box = { cols: 4, rows: 2 };
  // Three local renders in flight, then a fourth request waiting for a slot.
  for (let i = 0; i < 4; i++) {
    kittyPreview({ ...source, imageId: `old-${i}`, convId: "old", localBase64: i < 3 ? "UE5H" : undefined }, box);
  }
  switched = true;
  handleEvent({ type: "ssh_status", state: "connected", switched: true, mode: "remote", alias: "next", message: "" } as never,
    createInitialState(), {} as never);
  gate.resolve();
  kittyPreview(source, box);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(kittyPreview(source, box).phase).toBe("ready");
  expect(sent).toEqual([source.imageId]);
  expect(saved.map(key => key.split(":")[0])).toEqual([source.imageId]);
});
