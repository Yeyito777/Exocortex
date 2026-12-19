import { expect, test } from "bun:test";
import { stripAnsi } from "./historycursor";
import { beginImagePaste, imagesReady, submitAfterPaste } from "./imagepaste";
import { handlePromptKey } from "./promptline";
import { openQueuePrompt } from "./queue";
import { renderImageIndicator } from "./render";
import { createInitialState, type RenderState } from "./state";
import { TerminalClipboardClient, TerminalControlBuffer } from "./terminalclipboard";

const png = { mediaType: "image/png" as const, sizeBytes: 1, base64: "YQ==" };
const jpeg = { mediaType: "image/jpeg" as const, sizeBytes: 1, base64: "Yg==" };
const frame = (status: string) => `\x1b]5522;type=read:status=${status}\x1b\\`;
const offer = frame("OK:pw=abc") + frame("DATA:mime=Lg==;aW1hZ2UvcG5n") + frame("DONE");

function imageLabel(state: RenderState) {
  return stripAnsi(renderImageIndicator(state.pendingImages, 80)).slice(1, -1).trim();
}

function terminal() {
  const state = createInitialState();
  const client = new TerminalClipboardClient({
    write() {},
    onImageStart: mime => beginImagePaste(state, mime, () => {}),
    onText() {},
  });
  const input = new TerminalControlBuffer(
    char => { handlePromptKey(state, { type: "char", char }); },
    seq => client.handleControlSequence(seq),
  );
  return { state, input, client, label: () => imageLabel(state) };
}

test("the final label appears before DATA, typing works mid-transfer and Enter waits for all bytes", async () => {
  const { state, input, client, label } = terminal();
  const bytes = Buffer.alloc(4096, 0x47);
  const data = frame(`DATA:mime=aW1hZ2UvcG5n;${bytes.toString("base64")}`);
  input.feed(offer);
  expect(label()).toBe("📎 Image pasted (PNG)");
  input.feed(frame("OK:size=2097152"));
  const initialLabel = label();
  expect(initialLabel).toBe("📎 Image pasted (PNG, 2.0 MB)");
  for (let i = 0; i < 256; i++) input.feed(data);
  input.feed("a");
  expect(state.inputBuffer).toBe("a");
  openQueuePrompt(state, "a");
  expect(state.queuePrompt).toBeNull();
  let sends = 0;
  const sent = submitAfterPaste(state, () => sends++);
  for (let i = 0; i < 256; i++) input.feed(data);
  input.feed(frame("DONE"));
  expect(sends).toBe(0);
  await sent;
  expect(sends).toBe(1);
  expect(label()).toBe(initialLabel);
  expect(state.pendingImages[0]).toEqual({
    mediaType: "image/png", sizeBytes: 2097152, base64: Buffer.alloc(2097152, 0x47).toString("base64"),
  });
  client.dispose();
});

test("unknown totals leave the label stable and interrupted transfers drop the slot", () => {
  const { state, input, client, label } = terminal();
  input.feed(offer + frame("OK") + frame("DATA:mime=aW1hZ2UvcG5n;YQ=="));
  expect(label()).toBe("📎 Image pasted (PNG)");
  input.feed(frame("DATA:mime=aW1hZ2UvcG5n;invalid"));
  expect(state.pendingImages).toEqual([]);
  expect(label()).toBe("");
  input.feed(offer + frame("OK:size=200") + frame("DATA:mime=aW1hZ2UvcG5n;YQ==") + frame("DONE"));
  expect(state.pendingImages).toEqual([]);
  expect(state.messages.at(-1)).toMatchObject({ text: expect.stringContaining("Incomplete") });
  client.dispose();
});

test("out-of-order completion preserves paste order, caption and focus", () => {
  const state = createInitialState();
  const first = beginImagePaste(state, undefined, () => {});
  expect(imageLabel(state)).toBe("📎 Image pasted");
  const second = beginImagePaste(state, "image/jpeg", () => {});
  expect(imageLabel(state)).toBe("📎 2 images");
  first.progress({ mediaType: "image/png", sizeBytes: 1 });
  state.chatFocus = "history";
  second.finish(jpeg);
  expect(imagesReady(state.pendingImages)).toBe(false);
  const label = imageLabel(state);
  expect(label).toBe("📎 2 images (PNG 1 B, JPG 1 B)");
  first.finish(png);
  expect(state.pendingImages).toEqual([png, jpeg]);
  expect(imageLabel(state)).toBe(label);
  expect(state.chatFocus).toBe("history");
});

for (const action of ["remove", "edit", "switch", "replace", "fail"] as const) {
  test(`${action} cancels a submission waiting for a paste`, async () => {
    const state = createInitialState();
    const paste = beginImagePaste(state, "image/png", () => {});
    const sent = submitAfterPaste(state, () => { throw new Error("unexpected submit"); });
    if (action === "remove") handlePromptKey(state, { type: "backspace" });
    if (action === "edit") state.inputBuffer = "changed";
    if (action === "switch") state.convId = "another";
    if (action === "replace") state.pendingImages = [];
    paste.finish(action === "fail" ? null : png);
    await sent;
    expect(state.pendingImages).toEqual(action === "edit" || action === "switch" ? [png] : []);
  });
}
