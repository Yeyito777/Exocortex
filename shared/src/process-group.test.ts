import { afterEach, expect, spyOn, test } from "bun:test";
import { ProcessGroup } from "./process-group";

const PID = 4_190_001;
let kill: ReturnType<typeof spyOn<typeof process, "kill">> | undefined;
afterEach(() => kill?.mockRestore());

test("a group seen empty after its command exited is never signalled again, whoever has the id now", () => {
  let members = true;
  kill = spyOn(process, "kill").mockImplementation(() => {
    if (!members) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    return true;
  });
  const group = new ProcessGroup(PID);
  group.leaderExited();
  expect(group.signal("SIGTERM")).toBe(true);
  members = false;
  expect(group.alive()).toBe(false);
  members = true; // the id now belongs to another command
  kill.mockClear();
  expect(group.signal("SIGKILL")).toBe(false);
  expect(kill).not.toHaveBeenCalled();
});
