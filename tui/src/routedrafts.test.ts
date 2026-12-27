import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmEditMessage, openEditMessageModal } from "./editmessage";
import { layoutHistory } from "./historylayout";
import { PromptDraftStore } from "./promptdrafts";
import { queueDraft } from "./queue";
import { RouteDraftStore, unconfirmedNotice } from "./routedrafts";
import { createInitialState } from "./state";

let dir: string;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
const dead = () => false;

test("the same ID on two daemons, a blank chat and normal typing survive together", () => {
  dir = mkdtempSync(join(tmpdir(), "route-drafts-"));
  const root = join(dir, "unconfirmed");
  const first = new RouteDraftStore(root, { pid: 123, isAlive: dead });
  const state = createInitialState();
  const prompt = new PromptDraftStore(dir, { pid: 123, isAlive: dead });
  const images = [{ mediaType: "image/png" as const, base64: "YQ==", sizeBytes: 1 }];
  const replyQuote = { author: "agent" as const, id: "prior", excerpt: "Quoted answer", at: 123 };
  const text = "multiple\nlines 🐳";
  const remote = first.forRoute("ssh:away");
  remote.set(queueDraft(state, { convId: "same", text, images, replyQuote, replyTo: replyQuote.id,
    timing: "message-end", source: "daemon" }), "same");
  remote.set({ role: "user", text: "first", metadata: null }, null);
  remote.set({ role: "user", text: "elsewhere", metadata: null }, "other");
  first.forRoute("local").set({ role: "user", text: "local text", metadata: null }, "same");
  first.save();
  first.flushSync();
  prompt.observe("new typing", 3);
  prompt.flushSync();
  if (process.platform !== "win32") expect(statSync(join(root, "123.json")).mode & 0o077).toBe(0);
  expect(new RouteDraftStore(root, { pid: 234, isAlive: pid => pid === 123 }).forRoute("ssh:away").size).toBe(0);

  const claimed = new RouteDraftStore(root, { pid: 456, isAlive: dead });
  expect(new PromptDraftStore(dir, { pid: 456, isAlive: dead }).claim()).toEqual({ text: "new typing", cursor: 3 });
  expect(claimed.forRoute("ssh:other").size).toBe(0);
  expect(claimed.forRoute("local").size).toBe(1);
  state.convId = "same";
  state.routeDrafts = claimed.forRoute("ssh:away");
  expect(state.routeDrafts.size).toBe(3);
  const visible = () => layoutHistory(state, 90, 25).lines.join("\n");
  expect(visible()).toContain("Quoted answer");
  expect(visible()).toContain("multiple");
  expect(visible()).not.toContain("local text");
  expect(visible()).not.toContain("elsewhere");
  expect(visible()).not.toContain("first");
  expect(state.messages).toEqual([]);
  expect(state.queuedMessages).toEqual([]);
  openEditMessageModal(state);
  expect(state.editMessagePrompt?.items).toHaveLength(1);
  expect(confirmEditMessage(state)).toEqual({ action: "edit_waiting" });
  expect(state.inputBuffer).toBe(text);
  expect(state.pendingImages).toEqual(images);
  expect(state.replyTarget).toEqual({ convId: "same", quote: replyQuote });
  expect(visible()).not.toContain("multiple");
  expect(visible()).not.toContain("Delivery unconfirmed");
  claimed.save();
  claimed.flushSync();
  const next = new RouteDraftStore(root, { pid: 789, isAlive: dead });
  expect([...next.forRoute("ssh:away").values()]).toEqual([null, "other"]);
  expect([...next.forRoute("local").keys()][0]?.text).toBe("local text");
  expect(readFileSync(join(root, "789.json"), "utf8")).not.toContain("YQ==");
});

test("the switch notice survives a fresh layout and clears independently of the history", () => {
  const state = createInitialState();
  const visible = () => layoutHistory(state, 90, 25).lines.join("\n");
  const before = visible();
  state.routeNotices = [unconfirmedNotice("local", 2)];
  expect(visible()).toContain("2 messages to the local daemon weren't confirmed. Kept.");
  state.routeNotices = [];
  expect(visible()).toBe(before);
});

test("a newer unconfirmed-message format survives startup and another route save", () => {
  dir = mkdtempSync(join(tmpdir(), "route-drafts-"));
  const path = join(dir, "100.json");
  const raw = JSON.stringify({ format: 2, drafts: [{ route: "ssh:remote", text: "keep me" }] });
  writeFileSync(path, raw);
  const store = new RouteDraftStore(dir, { pid: 100, isAlive: dead });
  expect(store.forRoute("ssh:remote").size).toBe(0);
  store.forRoute("local").set({ role: "user", text: "new text", metadata: null }, "other");
  store.save();
  store.flushSync();
  expect(readFileSync(path, "utf8")).toBe(raw);
  const next = new RouteDraftStore(dir, { pid: 200, isAlive: dead });
  expect([...next.forRoute("local").keys()].map(m => m.text)).toEqual(["new text"]);
  expect(readFileSync(path, "utf8")).toBe(raw);
});

test("a recalled message stays on its route even if the ordinary draft slot becomes writable", () => {
  dir = mkdtempSync(join(tmpdir(), "route-drafts-"));
  const path = join(dir, "123.json");
  const root = join(dir, "unconfirmed");
  const source = join(root, "123.json");
  const options = { pid: 123, isAlive: dead };
  const store = new RouteDraftStore(root, options);
  const prompt = new PromptDraftStore(dir, options);
  const state = createInitialState();
  const message = { role: "user" as const, text: "unsent", metadata: null };
  const route = store.forRoute("ssh:away");
  route.set(message, null);
  store.save();
  store.flushSync();
  mkdirSync(path); // the ordinary prompt could not be saved here
  route.delete(message);
  state.inputBuffer = message.text;
  state.cursorPos = message.text.length;
  store.recalled("ssh:away", null, message);
  store.observePrompt(prompt, state);
  store.forRoute("local").set({ role: "user", text: "other", metadata: null }, "second");
  store.save();
  prompt.flushSync();
  store.flushSync();
  expect(JSON.parse(readFileSync(source, "utf8")).drafts.map((d: { text: string }) => d.text))
    .toEqual(["unsent", "other"]);
  rmdirSync(path);
  prompt.flushSync();
  store.flushSync();
  expect(existsSync(path)).toBe(false);
  state.inputBuffer += " + edit";
  store.observePrompt(prompt, state);
  store.flushSync();
  expect(JSON.parse(readFileSync(source, "utf8")).drafts.map((d: { text: string }) => d.text))
    .toEqual(["unsent + edit", "other"]);
  state.inputBuffer = "";
  store.observePrompt(prompt, state);
  store.flushSync();
  expect(JSON.parse(readFileSync(source, "utf8")).drafts.map((d: { text: string }) => d.text)).toEqual(["other"]);
});

test("an untouched recalled photo and reply stay in their chat when the prompt cannot store them", () => {
  dir = mkdtempSync(join(tmpdir(), "route-drafts-"));
  const root = join(dir, "unconfirmed");
  const state = createInitialState();
  const options = { pid: 123, isAlive: dead };
  const store = new RouteDraftStore(root, options);
  const prompt = new PromptDraftStore(dir, options);
  const images = [{ mediaType: "image/png" as const, base64: "YQ==", sizeBytes: 1 }];
  const replyQuote = { author: "agent" as const, id: "prior", excerpt: "earlier", at: 23 };
  const message = queueDraft(state, { convId: "here", text: "caption", images, replyQuote,
    replyTo: replyQuote.id, timing: "message-end", source: "daemon" });
  state.routeDrafts = store.forRoute("ssh:away");
  state.routeDrafts.set(message, "here");
  store.save();
  store.flushSync();
  state.convId = "here";
  openEditMessageModal(state);
  expect(confirmEditMessage(state)).toEqual({ action: "edit_waiting" });
  store.recalled("ssh:away", state.convId, message);
  store.observePrompt(prompt, state);
  prompt.flushSync();
  store.flushSync();
  expect(existsSync(join(dir, "123.json"))).toBe(false);
  const next = new RouteDraftStore(root, { pid: 234, isAlive: dead });
  expect([...next.forRoute("ssh:away").keys()]).toMatchObject([
    { text: "caption", images, metadata: { replyTo: replyQuote } },
  ]);
  expect(next.forRoute("local").size).toBe(0);
});

test.each(["photo", "reply", "photo and reply", "remove photo", "remove reply", "loading photo", "clear"])("editing a recovered caption in its chat survives exit (%s)", kind => {
  dir = mkdtempSync(join(tmpdir(), "route-drafts-"));
  const root = join(dir, "unconfirmed");
  const options = { pid: 123, isAlive: dead, writeDelayMs: 60_000 };
  const store = new RouteDraftStore(root, options);
  const prompt = new PromptDraftStore(dir, options);
  const state = createInitialState();
  const images = kind === "reply" ? undefined : [{ mediaType: "image/png" as const, base64: "YQ==", sizeBytes: 1 }];
  const replyQuote = kind === "photo" ? undefined : { author: "agent" as const, id: "prior", excerpt: "earlier", at: 23 };
  const message = queueDraft(state, { convId: "here", text: "caption", images, replyQuote,
    replyTo: replyQuote?.id, timing: "message-end", source: "daemon" });
  state.convId = "here";
  state.routeDrafts = store.forRoute("ssh:away");
  state.routeDrafts.set(message, "here");
  store.save();
  store.flushSync();
  openEditMessageModal(state);
  expect(confirmEditMessage(state)).toEqual({ action: "edit_waiting" });
  store.recalled("ssh:away", state.convId, message);
  store.observePrompt(prompt, state);
  for (const text of ["caption!", "new caption"]) {
    state.inputBuffer = text;
    state.cursorPos = text.length;
    store.observePrompt(prompt, state);
  }
  if (kind === "remove photo" || kind === "clear") state.pendingImages = [];
  if (kind === "remove reply" || kind === "clear") state.replyTarget = null;
  if (kind === "clear") state.inputBuffer = "";
  if (kind === "loading photo") state.pendingImages.push({ done: Promise.resolve(null) });
  store.observePrompt(prompt, state);
  prompt.flushSync();
  store.flushSync();
  const next = new RouteDraftStore(root, { pid: 234, isAlive: dead });
  const recovered = [...next.forRoute("ssh:away")];
  expect(new PromptDraftStore(dir, { pid: 234, isAlive: dead }).claim()).toBeNull();
  if (kind === "clear") {
    expect(recovered).toHaveLength(0);
    return;
  }
  expect(recovered).toHaveLength(1);
  expect(recovered[0][1]).toBe("here");
  expect(recovered[0][0].text).toBe("new caption");
  expect(recovered[0][0].images ?? []).toEqual(kind === "remove photo" ? [] : images ?? []);
  expect(recovered[0][0].metadata?.replyTo).toEqual(state.replyTarget?.quote);
});
