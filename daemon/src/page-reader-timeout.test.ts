import { expect, test } from "bun:test";
import { PageReader, pageRequest, type PageWorkerResponse } from "./page-reads";

test("an overdue page timeout lets already queued replies through", async () => {
  const worker = {
    onmessage: undefined as ((event: { data: PageWorkerResponse }) => void) | undefined,
    addEventListener() {}, postMessage() {}, terminate() {},
  };
  // Queue the watchdog first, then the worker messages, all due on the
  // same turn as they can be after a stall on the main thread.
  const reader = new PageReader("unused", 0, () => worker as unknown as Worker);
  try {
    const reply = (data: PageWorkerResponse) => worker.onmessage!({ data });
    reply({ ready: true });
    const request = pageRequest(1, undefined);
    const first = { request, page: null, revision: "1", olderFollows: false };
    const reads = [1, 2, 3].map(() => reader.read({ id: "test", first: request }));
    setTimeout(() => {
      for (const read of [1, 2, 3]) reply({ read, first });
    }, 0);
    expect(await Promise.all(reads)).toEqual(reads.map(() => ({ ...first, older: null })));
  } finally {
    reader.stop();
  }
});
