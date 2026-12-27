// The short voice suites launch the TUI directly from source.
import { mock } from "bun:test";
import { createVoiceInputController } from "./voice-controller";

mock.module("../voiceinput", () => ({ createVoiceInputController }));
