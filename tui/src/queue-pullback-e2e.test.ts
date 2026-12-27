import { expect, test } from "bun:test";
import { join } from "node:path";
import { RouteDraftStore } from "./routedrafts";
import { PromptDraftStore } from "./promptdrafts";
import { useVoiceTui, waitFor } from "./testhelpers/voicee2e";

const launch = useVoiceTui();
const convId = "waiting";
const entry = { id: "msg1", convId, text: "original", source: "daemon", timing: "message-end", createdAt: 1 } as const;
const photo = { mediaType: "image/png" as const, base64: "YQ==", sizeBytes: 1 };
async function recall(before = "", withPhoto = false) {
  const { fakeDaemon: remote, screen, proc, runtime } = await launch("ssh");
  const rows = () => screen.plainRows().join("\n");
  const prompt = () => screen.plainRows().slice(17).join("");
  const sent = () => remote.commands.filter(command => command.type === "send_message" || command.type === "queue_message");
  remote.broadcast({ type: "conversation_created", convId, provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false });
  await waitFor(() => remote.commands.some(c => c.type === "subscribe" && c.convId === convId));
  remote.broadcast({ type: "queue_updated", messages: [withPhoto ? { ...entry, images: [photo], replyTo: "prior" } : entry] });
  await waitFor(() => rows().includes(entry.text));
  proc.stdin.write(before + "\x17");
  await waitFor(() => rows().includes("Edit message:"));
  proc.stdin.write("\r");
  const command = await waitFor(() => remote.commands.find(c => c.type === "unqueue_message"));
  await waitFor(() => prompt().includes(entry.text));
  const reject = async () => {
    remote.broadcast({ type: "error", reqId: command.reqId, message: "already delivered" });
    remote.broadcast({ type: "queue_updated", messages: [], settledQueueIds: [entry.id] });
    await waitFor(() => rows().includes("already delivered"));
  };
  return { remote, proc, rows, prompt, sent, command, reject, runtime };
}

test.each([false, true])("a submitted correction stays with its photo and daemon until edited again (changed %s)", async changed => {
  if (process.platform === "win32") return;
  const { proc, prompt, sent, runtime } = await recall("", true);
  proc.stdin.write(" edited\r");
  await waitFor(() => prompt().includes("original edited"));
  if (changed) {
    proc.stdin.write(" more");
    await waitFor(() => prompt().includes("edited more"));
  }
  proc.stdin.write("\x03");
  await proc.exited;
  const dir = join(runtime, "prompt-drafts");
  expect(sent()).toEqual([]);
  const ordinary = new PromptDraftStore(dir).claim();
  const saved = new RouteDraftStore(join(dir, "unconfirmed"));
  if (changed) {
    expect(ordinary?.text).toBe("original edited more");
    expect(saved.forRoute("ssh:fixture").size).toBe(0);
    return;
  }
  expect(ordinary).toBeNull();
  expect(saved.forRoute("local").size).toBe(0);
  expect([...saved.forRoute("ssh:fixture")]).toMatchObject([[
    { text: "original edited", images: [photo], metadata: { replyTo: { id: "prior" } } }, convId,
  ]]);
}, 15_000);

test("a refused Ctrl-W pullback cannot send a duplicate or lose the correction typed while waiting", async () => {
  if (process.platform === "win32") return;
  const { proc, prompt, sent, command, reject } = await recall();
  proc.stdin.write(" edited\r");
  await waitFor(() => prompt().includes("edited") || sent().length);
  await reject();
  expect(sent()).toEqual([]);
  expect(prompt()).toContain("original edited");
  expect(command.requirePresent).toBe(true);
  expect(command.expectedTiming).toBe(entry.timing);
}, 15_000);

test("a refused Ctrl-W pullback leaves an untouched draft as it was", async () => {
  if (process.platform === "win32") return;
  const { reject, prompt } = await recall("previous text");
  await reject();
  expect(prompt()).toContain("previous text");
  expect(prompt()).not.toContain(entry.text);
}, 15_000);

test("Ctrl-W waits for its own removal receipt before resubmitting once", async () => {
  if (process.platform === "win32") return;
  const { proc, remote, command, sent, rows } = await recall();
  proc.stdin.write(" changed\r");
  await waitFor(() => rows().includes("changed"));
  // A settled replay of the earlier enqueue does not confirm a pullback.
  remote.broadcast({ type: "queue_updated", messages: [], settledQueueIds: [entry.id] });
  remote.broadcast({ type: "system_message", convId, text: "pre-ack" });
  await waitFor(() => rows().includes("pre-ack"));
  expect(sent()).toEqual([]);
  remote.broadcast({ type: "ack", reqId: command.reqId, removedQueueId: entry.id });
  await waitFor(() => sent().length);
  expect(sent().map(c => c.text)).toEqual(["original changed"]);
}, 15_000);

test("an old daemon's idempotent unqueue acknowledgement cannot trigger a duplicate", async () => {
  if (process.platform === "win32") return;
  const { proc, remote, command, prompt, sent, rows } = await recall();
  proc.stdin.write(" edited\r");
  await waitFor(() => rows().includes("edited"));
  remote.broadcast({ type: "ack", reqId: command.reqId });
  await waitFor(() => rows().includes("Queue removal unconfirmed"));
  expect(sent()).toEqual([]);
  expect(prompt()).toContain("original edited");
}, 15_000);

test("a delayed Ctrl-W acknowledgement does not send a newer draft", async () => {
  if (process.platform === "win32") return;
  const { proc, remote, command, prompt, sent, rows } = await recall();
  proc.stdin.write(" edited\r still typing");
  await waitFor(() => prompt().includes("still typing"));
  remote.broadcast({ type: "ack", reqId: command.reqId, removedQueueId: entry.id });
  remote.broadcast({ type: "system_message", convId, text: "after receipt" });
  await waitFor(() => rows().includes("after receipt"));
  expect(sent()).toEqual([]);
  expect(prompt()).toContain("original edited still typing");
}, 15_000);

test("a lost Ctrl-W receipt followed by an absent row keeps the only copy of the prompt", async () => {
  if (process.platform === "win32") return;
  const { remote, prompt, reject, sent } = await recall();
  remote.dropConnections();
  await waitFor(() => remote.commands.filter(c => c.type === "unqueue_message").length === 2);
  await reject();
  expect(sent()).toEqual([]);
  expect(prompt()).toContain(entry.text);
}, 15_000);

test.each(["ack", "error"] as const)("a refused pullback only erases text accepted by the queue (%s)", async result => {
  if (process.platform === "win32") return;
  const { proc, screen, fakeDaemon: { broadcast, commands } } = await launch("local");
  const rows = () => screen.plainRows().join("\n");
  broadcast({ type: "conversation_created", convId, provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false });
  await waitFor(() => commands.some(c => c.type === "subscribe" && c.convId === convId));
  proc.stdin.write("private caption /queue 5m\r");
  const queued = await waitFor(() => commands.find(c => c.type === "queue_message"));
  proc.stdin.write("\x17\r");
  const pulled = await waitFor(() => commands.find(c => c.type === "unqueue_message"));
  if (result === "ack") broadcast({ type: "ack", reqId: queued.reqId, convId });
  else broadcast({ type: "error", reqId: queued.reqId, convId, message: "queue refused" });
  broadcast({ type: "error", reqId: pulled.reqId, message: "no longer queued" });
  await waitFor(() => rows().includes("no longer queued"));
  expect(screen.plainRows().slice(17).join("").includes("private caption")).toBe(result === "error");
  expect(commands.filter(c => c.type === "queue_message")).toHaveLength(1);
}, 15_000);
