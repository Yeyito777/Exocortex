import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sidebarListDelta, sidebarBucket } from "@exocortex/shared/sidebar-digest";
import { SidebarCache } from "./sidebar-cache";
import type { ConversationSummary, Event, FolderSummary } from "./protocol";

const summary = (i: number, extra: Partial<ConversationSummary> = {}): ConversationSummary => ({
  id: `conv-${i}`, provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false,
  createdAt: i, updatedAt: i, messageCount: i, title: `t${i} 🐋`, marked: false, pinned: false, sortOrder: i,
  folderId: null, ...extra,
} as ConversationSummary);
const folders = [{ id: "f1", name: "One", sortOrder: 0 }] as unknown as FolderSummary[];
const list = (conversations: ConversationSummary[], folderList = folders): Event =>
  ({ type: "conversations_list", conversations, folders: folderList });

function daemonAnswer(conversations: ConversationSummary[], folderList: FolderSummary[], cache: SidebarCache, alias = "whale"): Event {
  const digest = cache.beginSync(alias)!;
  expect(digest).not.toBeNull();
  const delta = sidebarListDelta(conversations, folderList, digest);
  return { type: "conversations_list", ...(delta ?? { conversations, folders: folderList }) };
}

const sorted = (event: Event | null) => event?.type === "conversations_list"
  ? event.conversations.map(c => JSON.stringify(c)).sort() : null;

describe("SidebarCache", () => {
  const base = Array.from({ length: 300 }, (_, i) => summary(i));

  test("rebuilds the daemon's list from a digest answer, following events seen meanwhile", () => {
    const cache = new SidebarCache();
    cache.receive(list(base), "whale");
    cache.receive({ type: "conversation_updated", summary: summary(3, { title: "seen live" }) }, "whale");
    cache.receive({ type: "conversation_pinned", convId: "conv-4", pinned: true }, "whale");
    cache.receive({ type: "conversation_deleted", convId: "conv-5" }, "whale");
    // Daemon state after the outage: the live events plus one offline rename.
    const daemon = base.filter(c => c.id !== "conv-5").map(c =>
      c.id === "conv-3" ? summary(3, { title: "seen live" })
      : c.id === "conv-4" ? { ...c, pinned: true }
      : c.id === "conv-9" ? summary(9, { title: "offline rename" }) : c);
    const answer = daemonAnswer(daemon, folders, cache);
    expect(answer.type === "conversations_list" && answer.sidebarBuckets).toEqual([sidebarBucket("conv-9")]);
    const rebuilt = cache.receive(answer, "whale");
    expect(sorted(rebuilt)).toEqual(sorted(list(daemon)));
    expect(rebuilt && "sidebarBuckets" in rebuilt).toBe(false);
    expect(rebuilt?.type === "conversations_list" && rebuilt.folders).toEqual(folders);
  });

  test("an answer without its pinned base asks for a full list", () => {
    const cache = new SidebarCache();
    cache.receive(list(base), "whale");
    const answer = daemonAnswer(base, folders, cache);
    cache.receive(list(base), "whale"); // a full list arrives first and settles the pin
    expect(cache.receive(answer, "whale")).toBeNull();
  });

  test("never offers one host's rows to another", () => {
    const cache = new SidebarCache();
    cache.receive(list(base), "whale");
    expect(cache.beginSync("laptop")).toBeNull();
    cache.receive({ type: "conversation_updated", summary: summary(1) }, "laptop");
    expect(cache.beginSync("whale")).toBeNull();
  });

  test("folder patches keep folder hashes aligned with the daemon", () => {
    const cache = new SidebarCache();
    cache.receive(list(base), "whale");
    const added = { id: "f2", name: "Two", sortOrder: 1 } as unknown as FolderSummary;
    cache.receive({ type: "sidebar_state_patched", folders: [added] }, "whale");
    const answer = daemonAnswer(base, [...folders, added], cache);
    expect(answer.type === "conversations_list" && answer.folders).toBeUndefined();
    const rebuilt = cache.receive(answer, "whale");
    expect(rebuilt?.type === "conversations_list" && rebuilt.folders).toEqual([...folders, added]);
  });

  test("bulk folder updates keep the old positions and append only new folders in patch order", () => {
    const cache = new SidebarCache();
    const original = Array.from({ length: 300 }, (_, i) =>
      ({ ...folders[0]!, id: "folder" + i, name: "Old " + i, sortOrder: i }));
    cache.receive(list(base, original), "whale");
    const edited = original.slice(1).map(folder => ({ ...folder, name: "New " + folder.id }));
    const added = ["extra-z", "extra-a"].map(id => ({ ...folders[0]!, id }));
    cache.receive({
      type: "sidebar_state_patched", removedFolderIds: [original[0]!.id],
      folders: [added[0]!, ...edited.slice(1).reverse(), added[1]!],
    }, "whale");
    const expected = [original[1]!, ...edited.slice(1), ...added];
    const answer = daemonAnswer(base, expected, cache);
    expect(answer.type === "conversations_list" && answer.folders).toBeUndefined();
    const rebuilt = cache.receive(answer, "whale");
    expect(rebuilt?.type === "conversations_list" && rebuilt.folders).toEqual(expected);
  });

  describe("saved for the next start", () => {
    const dirs: string[] = [];
    afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
    const saved = () => {
      const dir = mkdtempSync(join(tmpdir(), "sidebar-cache-"));
      dirs.push(dir);
      const path = (alias: string) => join(dir, "deeper", alias);
      const cache = new SidebarCache(path);
      cache.receive(list(base), "whale");
      cache.receive({ type: "conversation_updated", summary: summary(3, { title: "tab\t line\n 🐋" }) }, "whale");
      cache.flushSync();
      return { path, cache, now: base.map(c => c.id === "conv-3" ? summary(3, { title: "tab\t line\n 🐋" }) : c) };
    };

    test("a return to the previous host uses its newest snapshot before the background save lands", () => {
      const { cache, now } = saved();
      const changed = now.slice(1);
      cache.receive({ type: "conversation_deleted", convId: now[0]!.id }, "whale");
      cache.receive(list(base.slice(0, 2)), "laptop");
      // Probe right away, before the older file can have been replaced.
      const answer = daemonAnswer(changed, folders, cache);
      const rebuilt = cache.receive(answer, "whale");
      cache.flushSync();
      expect(answer.type === "conversations_list" && answer.sidebarBuckets).toEqual([]);
      expect(sorted(rebuilt)).toEqual(sorted(list(changed)));
    });

    test("history reads and unchanged replies do not overwrite a newer saved list from another TUI", () => {
      const { cache, path, now } = saved();
      const answer = daemonAnswer(now, folders, cache);
      cache.receive(answer, "whale");
      cache.receive({
        type: "conversation_loaded", convId: "conv-1", provider: "openai", model: "gpt-5.5", effort: "high",
        fastMode: false, entries: [], toolOutputsIncluded: false, contextTokens: null,
      }, "whale");
      const peer = new SidebarCache(path);
      const changed = now.slice(1);
      peer.receive(list(changed), "whale");
      peer.flushSync();
      cache.flushSync();
      const savedAnswer = daemonAnswer(changed, folders, new SidebarCache(path));
      expect(savedAnswer.type === "conversations_list" && savedAnswer.sidebarBuckets).toEqual([]);
    });

    test("a new process gets only what changed, whatever arrives before the answer", () => {
      const { path, now } = saved();
      expect(statSync(path("whale")).mode & 0o777).toBe(0o600);
      const next = new SidebarCache(path);
      expect(next.holds("whale")).toBe(false);
      const daemon = now.map(c => c.id === "conv-9" ? summary(9, { title: "changed since" }) : c);
      const answer = daemonAnswer(daemon, folders, next);
      expect(answer.type === "conversations_list" && answer.sidebarBuckets).toEqual([sidebarBucket("conv-9")]);
      next.receive({ type: "conversation_updated", summary: summary(9, { title: "changed since" }) }, "whale");
      const rebuilt = next.receive(answer, "whale");
      expect(sorted(rebuilt)).toEqual(sorted(list(daemon)));
      expect(rebuilt?.type === "conversations_list" && rebuilt.folders).toEqual(folders);
      expect(next.holds("whale")).toBe(true);
    });

    test("rows parsed while the answer is on its way, some or all of them, make the same list", async () => {
      for (const turns of [1, 10]) {
        const { path, now } = saved();
        const next = new SidebarCache(path);
        const daemon = now.map(c => c.id === "conv-250" ? summary(250, { title: "changed since" }) : c).filter(c => c.id !== "conv-8");
        const answer = daemonAnswer(daemon, folders, next);
        for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve));
        expect(sorted(next.receive(answer, "whale"))).toEqual(sorted(list(daemon)));
      }
    });

    test("another host, a damaged file and rows of the last host offer nothing", () => {
      const { path, cache } = saved();
      expect(new SidebarCache(path).beginSync("laptop")).toBeNull();
      const next = new SidebarCache(path);
      expect(next.beginSync("whale")).not.toBeNull();
      // Its answer never came: rows from elsewhere are not what the digest stood for.
      next.receive({ type: "conversation_updated", summary: summary(1) }, "laptop");
      expect(next.receive({ type: "conversations_list", conversations: [], sidebarBuckets: [] }, "whale")).toBeNull();
      writeFileSync(path("whale"), readFileSync(path("whale"), "utf8").replace('"title":"t7 ', '"title":"t8 '));
      expect(new SidebarCache(path).beginSync("whale")).toBeNull();
      // Moving on to another host saves this one's.
      cache.receive({ type: "conversation_deleted", convId: "conv-1" }, "whale");
      cache.receive(list(base.slice(0, 5)), "laptop");
      cache.flushSync();
      expect(existsSync(path("laptop"))).toBe(true);
      expect(new SidebarCache(path).beginSync("whale")).not.toBeNull();
    });
  });
});
