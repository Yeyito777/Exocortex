import { describe, expect, test } from "bun:test";
import { handlePromptKey } from "./promptline";
import { RemotePathCompletionController } from "./remote-path-completion";
import { createInitialState, type RenderState } from "./state";
import type { PathDirectoryListing } from "./protocol";

interface RequestRecord {
  reqId: string;
  directory: string;
  prefix: string;
}

function setup(now: () => number = Date.now): {
  state: RenderState;
  controller: RemotePathCompletionController;
  requests: RequestRecord[];
} {
  const state = createInitialState();
  state.sshRemote = { alias: "whale", connected: true };
  const requests: RequestRecord[] = [];
  const controller = new RemotePathCompletionController((directory, prefix) => {
    const reqId = `req-${requests.length + 1}`;
    requests.push({ reqId, directory, prefix });
    return reqId;
  }, now);
  controller.setRemoteAlias("whale");
  return { state, controller, requests };
}

function prompt(state: RenderState, text: string): void {
  state.inputBuffer = text;
  state.cursorPos = text.length;
  state.autocomplete = null;
}

function response(
  controller: RemotePathCompletionController,
  state: RenderState,
  reqId: string,
  listings: PathDirectoryListing[],
): void {
  const result = controller.handleEvent({
    type: "path_directory_entries",
    reqId,
    listings,
  }, state);
  expect(result.consumed).toBe(true);
}

describe("remote prompt path completion", () => {
  test("waits for the SSH daemon instead of reading the TUI host", () => {
    const { state, controller, requests } = setup();
    prompt(state, "/rem");

    expect(handlePromptKey(state, { type: "tab" }, controller)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("/rem");
    expect(requests).toEqual([{ reqId: "req-1", directory: "/", prefix: "rem" }]);

    response(controller, state, "req-1", [{
      directory: "/",
      prefix: "rem",
      entries: [{ name: "remote-only", type: "dir" }],
    }]);
    expect(state.inputBuffer).toBe("/remote-only/");
  });

  test("a fast SSH reconnect retries an unanswered Tab without waiting for the old lookup to expire", () => {
    const { state, controller, requests } = setup(() => 100);
    prompt(state, "~/proj");
    handlePromptKey(state, { type: "tab" }, controller);
    expect(requests).toHaveLength(1);

    controller.setRemoteAlias("whale");
    controller.transportConnected(state);
    expect(requests[1]).toEqual({ reqId: "req-2", directory: "~/", prefix: "proj" });
    response(controller, state, "req-2", [{
      directory: "~/", prefix: "proj", entries: [{ name: "project.txt", type: "file" }],
    }]);
    expect(state.inputBuffer).toBe("~/project.txt");
    expect(requests).toHaveLength(2);
  });

  test("uses daemon lookahead for the next Tab with no extra round trip", () => {
    const { state, controller, requests } = setup();
    prompt(state, "~/W");
    handlePromptKey(state, { type: "tab" }, controller);

    response(controller, state, "req-1", [
      {
        directory: "~/",
        prefix: "W",
        entries: [{ name: "Workspace", type: "dir" }],
      },
      {
        directory: "~/Workspace/",
        prefix: "",
        entries: [{ name: "Projects", type: "dir" }],
      },
    ]);
    expect(state.inputBuffer).toBe("~/Workspace/");
    const requestsAfterHydration = requests.length;

    handlePromptKey(state, { type: "tab" }, controller);
    expect(state.inputBuffer).toBe("~/Workspace/Projects/");
    expect(requests).toHaveLength(requestsAfterHydration);
  });

  test("adds one targeted lookahead request as the first basename character is typed", () => {
    const { state, controller, requests } = setup();
    prompt(state, "~");
    controller.observePrompt(state);
    prompt(state, "~/W");
    controller.observePrompt(state);
    prompt(state, "~/Wor");
    controller.observePrompt(state);

    expect(requests.map(request => ({ directory: request.directory, prefix: request.prefix }))).toEqual([
      { directory: "~/", prefix: "" },
      { directory: "~/", prefix: "W" },
    ]);
  });

  test("only prefetches a slash path once it stops matching the command popup", () => {
    const { state, controller, requests } = setup();
    for (const char of "/model") {
      handlePromptKey(state, { type: "char", char }, controller);
      controller.observePrompt(state);
    }
    expect(state.autocomplete?.type).toBe("command");
    expect(requests).toHaveLength(0);

    handlePromptKey(state, { type: "char", char: "." }, controller);
    controller.observePrompt(state);
    expect(state.autocomplete).toBeNull();
    expect(requests).toEqual([{ reqId: "req-1", directory: "/", prefix: "model." }]);
  });

  test("inline macro Tab cycling does not read the remote root", () => {
    const { state, controller, requests } = setup();
    prompt(state, "please ");
    for (const char of "/worktree") {
      handlePromptKey(state, { type: "char", char }, controller);
      controller.observePrompt(state);
    }
    expect(state.autocomplete?.type).toBe("macro");
    handlePromptKey(state, { type: "tab" }, controller);
    controller.observePrompt(state);
    expect(requests).toHaveLength(0);
  });

  test("a bare tilde stops prefetching once home arrives", () => {
    const { state, controller, requests } = setup();
    prompt(state, "~");
    controller.observePrompt(state);
    response(controller, state, "req-1", [{ directory: "~/", prefix: "", entries: [] }]);
    expect(requests).toHaveLength(1);
  });

  test("reuses fresh lookahead and refreshes a unique child only once when stale", () => {
    let time = 0;
    const { state, controller, requests } = setup(() => time);
    prompt(state, "~/W");
    controller.observePrompt(state);
    const parent: PathDirectoryListing = {
      directory: "~/", prefix: "W", entries: [{ name: "Workspace", type: "dir" }],
    };
    const child = { directory: "~/Workspace/", prefix: "", entries: [] };
    response(controller, state, "req-1", [parent, child]);
    prompt(state, "~/Wo");
    controller.observePrompt(state);
    expect(requests).toHaveLength(1);

    time += 20_000;
    controller.observePrompt(state);
    expect(requests.slice(1).map(r => r.directory)).toEqual(["~/", "~/Workspace/"]);
    response(controller, state, "req-2", [{ ...parent, prefix: "Wo" }]);
    response(controller, state, "req-3", [child]);
    expect(requests).toHaveLength(3);
  });

  test("a unique child missing from lookahead is fetched once even on error", () => {
    const { state, controller, requests } = setup();
    prompt(state, "~/W");
    controller.observePrompt(state);
    response(controller, state, "req-1", [{
      directory: "~/", prefix: "W", entries: [{ name: "Workspace", type: "dir" }],
    }]);
    expect(requests[1]?.directory).toBe("~/Workspace/");
    controller.handleEvent({ type: "error", reqId: "req-2", message: "Unavailable" }, state);
    expect(requests).toHaveLength(2);
  });

  test("stops looking for a unique directory at the second match, but Tab gets every row", () => {
    const { state, controller, requests } = setup();
    prompt(state, "~/");
    controller.observePrompt(state);
    let reads = 0;
    response(controller, state, "req-1", [{
      directory: "~/", prefix: "", entries: [
        { name: "beta", type: "dir" },
        { name: "alpha", type: "dir" },
        { get name() { reads++; return "zulu"; }, type: "dir" },
        { name: ".hidden", type: "dir" },
      ],
    }]);
    expect(reads).toBe(0);
    expect(requests).toHaveLength(1);
    expect(controller.getFilesystemMatches("~/")?.map(m => m.name)).toEqual(["~/alpha/", "~/beta/", "~/zulu/"]);

    prompt(state, "~/.");
    controller.observePrompt(state);
    expect(requests[1]?.directory).toBe("~/.hidden/");
  });

  test("ignores files, hidden directories and unrelated prefixes when following a child", () => {
    const { state, controller, requests } = setup();
    prompt(state, "~/");
    controller.observePrompt(state);
    response(controller, state, "req-1", [{
      directory: "~/", prefix: "", entries: [
        { name: ".hidden", type: "dir" },
        { name: "project", type: "dir" },
        { name: "project.txt", type: "file" },
      ],
    }]);
    expect(requests[1]?.directory).toBe("~/project/");
    response(controller, state, "req-2", [{ directory: "~/project/", prefix: "", entries: [] }]);
    prompt(state, "~/other");
    controller.observePrompt(state);
    expect(requests).toHaveLength(2);
  });

  test("editing away and back cancels an outstanding Tab without losing the listing", () => {
    const { state, controller, requests } = setup();
    prompt(state, "~/pr");
    handlePromptKey(state, { type: "tab" }, controller);
    controller.observePrompt(state);
    handlePromptKey(state, { type: "char", char: "o" }, controller);
    controller.observePrompt(state);
    handlePromptKey(state, { type: "backspace" }, controller);
    controller.observePrompt(state);
    expect(state.inputBuffer).toBe("~/pr");
    response(controller, state, "req-1", [{
      directory: "~/", prefix: "pr", entries: [{ name: "project.txt", type: "file" }],
    }]);
    expect(state.inputBuffer).toBe("~/pr");
    handlePromptKey(state, { type: "tab" }, controller);
    expect(state.inputBuffer).toBe("~/project.txt");
    expect(requests).toHaveLength(1);
  });

  for (const change of ["conversation", "focus"] as const) {
    test(`a delayed Tab cannot change a prompt after a ${change} switch`, () => {
      const { state, controller } = setup();
      state.convId = "first";
      prompt(state, "~/pr");
      handlePromptKey(state, { type: "tab" }, controller);
      if (change === "conversation") state.convId = "second";
      else state.chatFocus = "history";
      response(controller, state, "req-1", [{
        directory: "~/", prefix: "pr", entries: [{ name: "project.txt", type: "file" }],
      }]);
      expect(state.inputBuffer).toBe("~/pr");
    });
  }

  test("partitions cache and pending completions by SSH alias", () => {
    const { state, controller, requests } = setup();
    prompt(state, "~/W");
    handlePromptKey(state, { type: "tab" }, controller);

    controller.setRemoteAlias("dolphin");
    state.sshRemote = { alias: "dolphin", connected: true };
    response(controller, state, "req-1", [{
      directory: "~/",
      prefix: "W",
      entries: [{ name: "WhaleWorkspace", type: "dir" }],
    }]);
    expect(state.inputBuffer).toBe("~/W");

    handlePromptKey(state, { type: "tab" }, controller);
    const dolphinRequest = requests.at(-1)!;
    response(controller, state, dolphinRequest.reqId, [{
      directory: "~/",
      prefix: "W",
      entries: [{ name: "WorkspaceDolphin", type: "dir" }],
    }]);
    expect(state.inputBuffer).toBe("~/WorkspaceDolphin/");

    controller.setRemoteAlias("whale");
    state.sshRemote = { alias: "whale", connected: true };
    prompt(state, "~/W");
    const beforeRehydrate = requests.length;
    handlePromptKey(state, { type: "tab" }, controller);
    expect(state.inputBuffer).toBe("~/WhaleWorkspace/");
    expect(requests).toHaveLength(beforeRehydrate);
  });

  test("a refreshed directory supersedes stale results for a narrower prefix", () => {
    let time = 0;
    const { state, controller, requests } = setup(() => time);
    prompt(state, "~/pro");
    controller.observePrompt(state);
    response(controller, state, "req-1", [{
      directory: "~/", prefix: "pro", entries: [{ name: "project-old", type: "file" }],
    }]);

    time += 20_000;
    prompt(state, "~/");
    controller.observePrompt(state);
    response(controller, state, "req-2", [{
      directory: "~/", prefix: "", entries: [{ name: "project-new", type: "file" }],
    }]);
    prompt(state, "~/pro");
    handlePromptKey(state, { type: "tab" }, controller);
    expect(state.inputBuffer).toBe("~/project-new");
    expect(requests).toHaveLength(2);

    // Expiring the refresh must not resurrect the older result.
    time += 20_000;
    prompt(state, "~/pro");
    handlePromptKey(state, { type: "tab" }, controller);
    expect(state.inputBuffer).toBe("~/project-new");
    expect(requests).toHaveLength(3);
  });

  test("a newer truncated directory cannot replace targeted results for a narrower prefix", () => {
    let time = 0;
    const { state, controller } = setup(() => time);
    prompt(state, "~/pro");
    controller.observePrompt(state);
    response(controller, state, "req-1", [{
      directory: "~/", prefix: "pro", entries: [{ name: "project", type: "file" }],
    }]);
    time++;
    prompt(state, "~/");
    controller.observePrompt(state);
    response(controller, state, "req-2", [{
      directory: "~/", prefix: "", truncated: true, entries: [{ name: "another", type: "file" }],
    }]);
    prompt(state, "~/pro");
    handlePromptKey(state, { type: "tab" }, controller);
    expect(state.inputBuffer).toBe("~/project");
  });

  test("completes optimistically from stale cache while refreshing it", () => {
    let time = 1_000;
    const { state, controller, requests } = setup(() => time);
    prompt(state, "/ca");
    handlePromptKey(state, { type: "tab" }, controller);
    response(controller, state, "req-1", [{
      directory: "/",
      prefix: "ca",
      entries: [{ name: "cached", type: "dir" }],
    }]);

    time += 20_000;
    prompt(state, "/ca");
    const before = requests.length;
    handlePromptKey(state, { type: "tab" }, controller);
    expect(state.inputBuffer).toBe("/cached/");
    expect(requests.length).toBeGreaterThan(before);
  });

  test("silently handles an older daemon's correlated unknown-command error", () => {
    const { state, controller } = setup();
    prompt(state, "/remote");
    handlePromptKey(state, { type: "tab" }, controller);

    const result = controller.handleEvent({
      type: "error",
      reqId: "req-1",
      message: "Unknown command: list_path_directory",
    }, state);
    expect(result).toEqual({ consumed: true, uiChanged: false });
    expect(state.inputBuffer).toBe("/remote");
  });
});
