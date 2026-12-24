import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { conversationWorkspaceDir, conversationWorkspacesDir, trashedConversationWorkspaceDir, trashedConversationWorkspacesDir } from "@exocortex/shared/paths";
import { clearConversationWorkspace, ensureConversationWorkspace, readyConversationWorkspace, reconcileConversationWorkspaces, restoreConversationWorkspace, trashConversationWorkspace } from "./workspace-service";

const ids: string[] = [];

function id(label: string): string {
  const value = `workspace-test-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  ids.push(value);
  return value;
}

/** As a new conversation with its first turn. */
function createConversationWorkspace(conversationId: string): string {
  clearConversationWorkspace(conversationId);
  return ensureConversationWorkspace(conversationId);
}

afterEach(() => {
  for (const conversationId of ids.splice(0)) {
    rmSync(conversationWorkspaceDir(conversationId), { recursive: true, force: true });
    rmSync(trashedConversationWorkspaceDir(conversationId), { recursive: true, force: true });
    if (!existsSync(trashedConversationWorkspacesDir())) continue;
    for (const entry of readdirSync(trashedConversationWorkspacesDir(), { withFileTypes: true })) {
      if (entry.name.startsWith(`${conversationId}.replaced-`) || entry.name.startsWith(`${conversationId}.orphaned-`)) {
        rmSync(join(trashedConversationWorkspacesDir(), entry.name), { recursive: true, force: true });
      }
    }
  }
});

describe("conversation workspace service", () => {
  test("creates a stable lazy workspace", () => {
    const conversationId = id("create");
    const first = ensureConversationWorkspace(conversationId);
    const second = ensureConversationWorkspace(conversationId);
    expect(first).toBe(conversationWorkspaceDir(conversationId));
    expect(second).toBe(first);
    expect(existsSync(first)).toBe(true);
  });

  test("is made off the main thread when nothing has to be recovered", async () => {
    const conversationId = id("ready"), live = conversationWorkspaceDir(conversationId);
    clearConversationWorkspace(conversationId);
    expect(existsSync(live)).toBe(false);
    expect(await Promise.all([readyConversationWorkspace(conversationId), readyConversationWorkspace(conversationId)])).toEqual([live, live]);
    expect(statSync(live).mode & 0o777).toBe(0o700);
    expect(await readyConversationWorkspace(conversationId)).toBe(live);
    chmodSync(live, 0o755);
    expect(await readyConversationWorkspace(conversationId)).toBeNull();
    chmodSync(live, 0o700);
    // Its files are in the trash: not an empty one instead.
    trashConversationWorkspace(conversationId);
    expect(await readyConversationWorkspace(conversationId)).toBeNull();
    expect(existsSync(live)).toBe(false);
  });

  test("trashes and restores workspace contents", () => {
    const conversationId = id("restore");
    const live = ensureConversationWorkspace(conversationId);
    writeFileSync(join(live, "state.txt"), "preserved");

    expect(trashConversationWorkspace(conversationId)).toBe(true);
    expect(existsSync(live)).toBe(false);
    expect(readFileSync(join(trashedConversationWorkspaceDir(conversationId), "state.txt"), "utf8")).toBe("preserved");

    expect(restoreConversationWorkspace(conversationId)).toBe(live);
    expect(readFileSync(join(live, "state.txt"), "utf8")).toBe("preserved");
  });

  test("lazy ensure recovers a workspace left in trash after a partial restore", () => {
    const conversationId = id("recover");
    const live = ensureConversationWorkspace(conversationId);
    writeFileSync(join(live, "state.txt"), "recovered");
    trashConversationWorkspace(conversationId);

    expect(ensureConversationWorkspace(conversationId)).toBe(live);
    expect(readFileSync(join(live, "state.txt"), "utf8")).toBe("recovered");
  });

  test("new conversation creation archives stale workspace trash instead of reviving it", () => {
    const conversationId = id("no-reuse");
    const first = createConversationWorkspace(conversationId);
    writeFileSync(join(first, "old.txt"), "old");
    trashConversationWorkspace(conversationId);
    const replacement = createConversationWorkspace(conversationId);
    expect(existsSync(join(replacement, "old.txt"))).toBe(false);
    const archivedOriginal = readdirSync(trashedConversationWorkspacesDir())
      .find(entry => entry.startsWith(`${conversationId}.replaced-`));
    expect(archivedOriginal).toBeDefined();
    expect(readFileSync(join(trashedConversationWorkspacesDir(), archivedOriginal!, "old.txt"), "utf8")).toBe("old");

    writeFileSync(join(replacement, "new.txt"), "new");
    trashConversationWorkspace(conversationId);
    expect(readFileSync(join(trashedConversationWorkspaceDir(conversationId), "new.txt"), "utf8")).toBe("new");
    expect(readdirSync(trashedConversationWorkspacesDir()).some(entry => entry.startsWith(`${conversationId}.replaced-`))).toBe(true);
  });

  test("new conversation creation preserves an orphaned live workspace and starts clean", () => {
    const conversationId = id("no-live-reuse");
    const orphan = createConversationWorkspace(conversationId);
    writeFileSync(join(orphan, "orphan.txt"), "orphan");
    const replacement = createConversationWorkspace(conversationId);
    expect(existsSync(join(replacement, "orphan.txt"))).toBe(false);
    const archivedOrphan = readdirSync(trashedConversationWorkspacesDir())
      .find(entry => entry.startsWith(`${conversationId}.replaced-`));
    expect(archivedOrphan).toBeDefined();
    expect(readFileSync(join(trashedConversationWorkspacesDir(), archivedOrphan!, "orphan.txt"), "utf8")).toBe("orphan");
  });

  test("refuses a restore when canonical trash collides with nonempty live data", () => {
    const conversationId = id("restore-collision");
    const old = createConversationWorkspace(conversationId);
    writeFileSync(join(old, "old.txt"), "old");
    trashConversationWorkspace(conversationId);
    const foreign = conversationWorkspaceDir(conversationId);
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "foreign.txt"), "foreign");

    expect(() => restoreConversationWorkspace(conversationId)).toThrow("Refusing to overwrite");
    expect(() => ensureConversationWorkspace(conversationId)).toThrow("Refusing to choose");
    expect(readFileSync(join(trashedConversationWorkspaceDir(conversationId), "old.txt"), "utf8")).toBe("old");
    expect(readFileSync(join(foreign, "foreign.txt"), "utf8")).toBe("foreign");
  });

  test("startup reconciliation moves unindexed live workspaces to trash", () => {
    const orphanId = id("reconcile-orphan");
    const liveId = id("reconcile-live");
    writeFileSync(join(createConversationWorkspace(orphanId), "orphan.txt"), "orphan");
    createConversationWorkspace(liveId);

    const otherLiveIds = readdirSync(conversationWorkspacesDir())
      .filter(entry => entry !== orphanId);
    const report = reconcileConversationWorkspaces(otherLiveIds);
    expect(report).toEqual({ movedToTrash: [orphanId], errors: [] });
    expect(existsSync(conversationWorkspaceDir(orphanId))).toBe(false);
    expect(existsSync(conversationWorkspaceDir(liveId))).toBe(true);
  });

  test("reconciliation preserves both stale trash and a crashed replacement create", () => {
    const conversationId = id("reconcile-reuse-crash");
    const original = createConversationWorkspace(conversationId);
    writeFileSync(join(original, "original.txt"), "original");
    trashConversationWorkspace(conversationId);
    const crashedReplacement = createConversationWorkspace(conversationId);
    writeFileSync(join(crashedReplacement, "replacement.txt"), "replacement");

    const otherLiveIds = readdirSync(conversationWorkspacesDir()).filter(entry => entry !== conversationId);
    reconcileConversationWorkspaces(otherLiveIds);

    expect(readFileSync(join(trashedConversationWorkspaceDir(conversationId), "replacement.txt"), "utf8")).toBe("replacement");
    const archivedOriginal = readdirSync(trashedConversationWorkspacesDir())
      .find(entry => entry.startsWith(`${conversationId}.replaced-`));
    expect(archivedOriginal).toBeDefined();
    expect(readFileSync(join(trashedConversationWorkspacesDir(), archivedOriginal!, "original.txt"), "utf8")).toBe("original");
  });
});
