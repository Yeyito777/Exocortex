// Preloaded only in the fake recorder's TUI. Advance the controller clock
// when the test has seen both the WAV file and the listening prompt. Leave
// the real input, animation, renderer and connection timers alone.
import { mock } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { createVoiceInputController } from "../voiceinput";

const create = createVoiceInputController;
const clock = join(process.env.EXOCORTEX_CONFIG_DIR!, "clip-clock");
mock.module("../voiceinput", () => ({
  createVoiceInputController(...[state, daemon, render, deps]: Parameters<typeof create>) {
    return create(state, daemon, render, {
      ...deps,
      now: () => (statSync(clock, { throwIfNoEntry: false })?.size ?? 0) * 650,
    });
  },
}));
