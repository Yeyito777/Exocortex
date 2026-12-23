/**
 * `bun test --preload` for *.cases.ts: the store's writes are made in their
 * worker, as in the daemon, and not on the test's thread.
 */
await import("../../test/setup-config");
const [{ startConversationWriter }, { saveEvents }] = await Promise.all([import("../src/persistence"), import("../src/conversations")]);
await startConversationWriter(saveEvents);
