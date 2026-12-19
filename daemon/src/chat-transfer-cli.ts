/** Run as a separate admin client; never block the daemon's event loop on a full archive read. */
import { isAppConversation, loadAppRegistry } from "./app-registry";
import { decodeChat, exportChat, fillEmptyChat } from "./chat-transfer";
import { sendCommand } from "./control";
import { SqliteConversationStore, sqliteConversationStoreIsCurrent, sqliteConversationStorePath } from "./sqlite-conversation-store";

const usage = `Usage:
  exocortexd chat copy SOURCE_ID SSH_ALIAS [--into-empty TARGET_ID]
  exocortexd chat export SOURCE_ID | ssh SSH_ALIAS exocortexd chat import [--into-empty TARGET_ID]
  exocortexd chat refresh TARGET_ID

Copy the committed owner chat, including replies and attachments, not work logs,
tools or workspace files. The source is never removed. Only import from a trusted
installation. With --into-empty, don't write to the destination until it finishes.`;

async function refresh(id: string) {
  const result = await sendCommand({ type: "reload_store_changes", changed: [id], removed: [] },
    "reload imported chat", 30_000, ["store_changes_reloaded"]);
  if (result.type !== "store_changes_reloaded" || !result.changed.includes(id)) {
    throw new Error("Destination busy or not reloaded");
  }
}

function readArchive(id: string) {
  if (isAppConversation(id)) throw new Error("App conversations are not owner chats");
  const store = new SqliteConversationStore({ readonly: true });
  try { return exportChat(store, id); } finally { store.close(); }
}

async function importArchive(target?: string) {
  if (process.stdin.isTTY) throw new Error("Pipe a trusted chat archive into stdin");
  if (!sqliteConversationStoreIsCurrent(sqliteConversationStorePath(), false)) {
    throw new Error("Start a matching Exocortex daemon before importing");
  }
  const chat = decodeChat(await Bun.stdin.text());
  if (!target) {
    const created = await sendCommand({ type: "new_conversation", ...chat.settings },
      "create chat", 30_000, ["conversation_created"]);
    if (created.type !== "conversation_created") throw new Error("Chat creation failed");
    target = created.convId;
    console.error(`Created destination ${target}`);
  }
  if (isAppConversation(target)) throw new Error("Cannot import into an app conversation");
  const info = await sendCommand({ type: "get_conversation_info", convId: target },
    "check destination", 30_000, ["conversation_info"]);
  if (info.type !== "conversation_info" || info.streaming || info.messageCount !== 0 || info.queuedMessages?.length) {
    throw new Error(`Destination ${target} must be empty, idle and have no queued messages`);
  }
  const store = new SqliteConversationStore();
  try { fillEmptyChat(store, target, chat.messages); } finally { store.close(); }
  try {
    await refresh(target);
  } catch (error) {
    throw new Error(`Chat saved. Do not import again. When idle, run exocortexd chat refresh ${target}: ${error}`);
  }
  console.log(JSON.stringify({ convId: target, chatEntries: chat.count }));
}

async function main([command, ...args]: string[]) {
  if (!command || command === "-h" || command === "--help") return console.log(usage);
  loadAppRegistry();
  if (command === "refresh" && args.length === 1) return refresh(args[0]);
  if (command === "export" && args.length === 1) {
    if (process.stdout.isTTY) throw new Error("Redirect the private archive to a pipe or a protected file");
    await Bun.write(Bun.stdout, readArchive(args[0]));
    return;
  }
  if (command !== "copy" && command !== "import") throw new Error(usage);
  const [id, host] = args;
  const options = args.slice(command === "copy" ? 2 : 0);
  // SSH sends the remote argv through a shell. Only pass a fixed verb and a
  // restricted identifier. No title, path or chat text goes in a command line.
  if (options.length && (options.length !== 2 || options[0] !== "--into-empty"
      || !/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(options[1]))) throw new Error(usage);
  if (command === "import") return importArchive(options[1]);
  if (!id || !host || !/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/.test(host)) throw new Error(usage);
  const ssh = Bun.spawn(["ssh", "-T", "--", host, "exocortexd", "chat", "import", ...options], {
    stdin: Buffer.from(readArchive(id)), stdout: "inherit", stderr: "inherit",
  });
  const code = await ssh.exited;
  if (code !== 0) throw new Error(`SSH transfer failed (${code}). Check the destination before retrying.`);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
