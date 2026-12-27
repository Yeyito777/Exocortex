// Advance only the voice controller clock after the test has seen the WAV
// and listening prompt. Input, animation and connection timers stay real.
import { statSync } from "node:fs";
import { join } from "node:path";
import { createVoiceInputController as realController } from "../voiceinput";

// Capture the original before the source launcher installs its module mock.
const create = realController;
const clock = join(process.env.EXOCORTEX_CONFIG_DIR!, "clip-clock");

export function createVoiceInputController(...[state, daemon, render, deps]: Parameters<typeof create>) {
  return create(state, daemon, render, {
    ...deps,
    now: () => (statSync(clock, { throwIfNoEntry: false })?.size ?? 0) * 650,
  });
}
