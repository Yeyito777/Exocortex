/** Pasted images of a chat that is not in memory (image-requests.ts). */
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as convStore from "./conversations";
import { findStoredImage, imageIdForBytes } from "./attachments";
import { resolveImageForPreview } from "./image-requests";
import type { StoredMessage } from "./messages";
import { sqliteConversationStorePath } from "./live-database";

const MODEL = "gpt-6.1-sol";
const IDS: string[] = [];
// As in the daemon: nothing loads a chat on the main thread.
convStore.requireAsyncConversationLoading();
const evict = async () => { await convStore.allStored(); convStore.conversationCacheInternalsForTest.evictClean(); };

afterEach(async () => { for (const id of IDS.splice(0)) convStore.remove(id); await convStore.allStored(); });

let seed = 0;
/** A 1×1 PNG no other test has. */
function png() {
  const bytes = Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"), Buffer.from(`no. ${seed++}`)]);
  return { bytes, id: imageIdForBytes(bytes) };
}
const pasted = (...images: Array<{ bytes: Buffer }>): StoredMessage => ({
  role: "user", metadata: { startedAt: 1, endedAt: 1, model: MODEL as never, tokens: 0 },
  content: [{ type: "text", text: "look" }, ...images.map(({ bytes }) => ({ type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data: bytes.toString("base64") } }))],
});
async function chat(id: string, messages: StoredMessage[]) {
  IDS.push(id);
  convStore.create(id, "openai", MODEL as never, "images");
  convStore.appendMessages(id, messages);
  await evict();
  expect(convStore.getCached(id)).toBeUndefined();
}

test("a pasted image is found without loading its chat, and then kept", async () => {
  const [a, b, c] = [png(), png(), png()];
  await chat("images-old", [pasted(a, b), { role: "assistant", content: "seen", metadata: null }, pasted(c)]);
  for (const { id, bytes } of [b, c, a]) {
    expect(findStoredImage(id)).toBeNull();
    expect(await resolveImageForPreview(id, "images-old")).toEqual({ bytes, mediaType: "image/png" });
    expect(findStoredImage(id)).not.toBeNull();
  }
  expect(await resolveImageForPreview(png().id, "images-old")).toBeNull();
  expect(await resolveImageForPreview(png().id, "no-such-chat")).toBeNull();
  expect(convStore.getCached("images-old")).toBeUndefined();
});

test("a copied chat shows the images it shares with the first", async () => {
  const image = png();
  await chat("images-source", [pasted(image)]);
  const copy = (await convStore.clone("images-source"))!.id;
  IDS.push(copy);
  await evict();
  expect((await resolveImageForPreview(image.id, copy))!.bytes).toEqual(image.bytes);
  expect(convStore.getCached(copy)).toBeUndefined();
});

test("an image whose stored bytes are damaged is not shown", async () => {
  const image = png();
  await chat("images-damaged", [pasted(image)]);
  const db = new Database(sqliteConversationStorePath());
  db.query("UPDATE message_blobs SET content_hash='x' WHERE conversation_id=? AND kind='image'").run("images-damaged");
  db.close();
  expect(await resolveImageForPreview(image.id, "images-damaged")).toBeNull();
});

test("an image of a prompt that is not saved yet is taken from memory", async () => {
  const image = png(), id = "images-unsaved";
  await chat(id, [pasted()]);
  (await convStore.getAsync(id))!.messages.push(pasted(image));
  expect((await resolveImageForPreview(image.id, id))!.bytes).toEqual(image.bytes);
  (await convStore.getAsync(id))!.messages.pop();
});
