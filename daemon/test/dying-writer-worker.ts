/** The database's writer, which dies at a save of a conversation titled so: before it is stored, or after and before saying so. */
import "../src/conversation-writer-worker";
import { SqliteConversationStore } from "../src/sqlite-conversation-store";

const apply = SqliteConversationStore.prototype.applyChatWrite;
SqliteConversationStore.prototype.applyChatWrite = function (write) {
  const title = (write as { fields?: { title?: string } }).fields?.title;
  if (title === "die before") {
    // A thread that dies keeps its lock for a while.
    if (this.db.inTransaction) this.db.exec("ROLLBACK");
    process.exit(1);
  }
  const result = apply.call(this, write);
  if (title === "die after") process.exit(1);
  return result;
};

const aside = SqliteConversationStore.prototype.applyBtwChange;
SqliteConversationStore.prototype.applyBtwChange = function (convId, panel, ids) {
  if (convId === "die before") process.exit(1);
  aside.call(this, convId, panel, ids);
  if (convId === "die after") process.exit(1);
};
