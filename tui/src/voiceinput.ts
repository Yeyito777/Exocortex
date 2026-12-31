import { voiceMarker, type FastMode, type VoiceClip } from "@exocortex/shared/messages";
/**
 * Hold-to-talk prompt controller.
 *
 * Keeps voice-specific state transitions out of main.ts so the TUI event loop
 * stays readable. Owns the recording/transcription lifecycle, inline spinner,
 * and transcript insertion back into the prompt buffer.
 */

import type { KeyEvent } from "./input";
import type { QueuedMessage, RenderState } from "./state";
import { focusPrompt, pushSystemMessage } from "./state";
import { theme } from "./theme";
import { pushUndo } from "./undo";
import { log } from "./log";
import {
  VoiceRecorder,
  VOICE_SPINNER_FRAMES,
  includeVoicePromptSuffix,
  insertVoiceTranscriptPreservingCursor,
  renderSubmittedVoicePrompt,
  sortVoicePromptJobs,
  voicePromptSubmittedText,
  type RecordedVoiceClip,
  type VoicePromptState,
} from "./voice";
import type { EffortLevel, ImageAttachment, ModelId, ProviderId, UserMessage } from "./messages";
import type { QueueTiming } from "./protocol";
import { editItemLooksLikePendingVoiceSubmission, removePendingVoiceEchoes } from "./pendingvoice";
import {
  deriveVoicePrefixText,
  deriveVoiceSuffixText,
  resolveVoiceInsertionPos,
} from "./voiceposition";
import { UNTRANSCRIBED_VOICE, type DictationSpan } from "./voicedraft";
import { expandMacros, macroEnvironmentForState } from "./macros";

const VOICE_RECORDING_REPEAT_INITIAL_GRACE_MS = 1000;
const VOICE_RECORDING_REPEAT_IDLE_TIMEOUT_MS = 250;
const VOICE_SPINNER_INTERVAL_MS = 80;
const VOICE_MIN_RECORDING_MS = 500;

interface VoiceRecorderLike {
  stop(): Promise<RecordedVoiceClip>;
  abort(): void;
}

interface VoiceTranscribeClient {
  transcribeAudio(
    audioBase64: string,
    mimeType: string,
    onSuccess: (text: string) => void,
    onError?: (message: string) => void,
    clipId?: string,
  ): void;
}

export interface SubmittedVoiceTranscription {
  message: UserMessage;
  queuedMessage?: QueuedMessage;
  startedAt: number;
  images?: ImageAttachment[];
  voiceClips?: VoiceClip[];
  convId: string | null;
  provider: ProviderId;
  model: ModelId;
  effort: EffortLevel;
  fastMode: FastMode;
  folderId: string | null;
  wasStreaming: boolean;
  /** The destination was still a local reservation when the user pressed Enter. */
  wasOptimistic?: boolean;
  fromChat?: boolean;
}

export interface SubmitVoiceTranscriptionOptions {
  queueTiming?: QueueTiming;
}

interface SubmittedVoiceSession {
  nativeAudio: boolean;
  spans: DictationSpan[];
  submission: SubmittedVoiceTranscription;
  failure?: string;
  buffer: string;
  jobs: VoicePromptState[];
}

interface VoiceSession {
  animationTimer: ReturnType<typeof setInterval> | null;
  recorder: VoiceRecorderLike | null;
  submitted: SubmittedVoiceSession | null;
  nextPromptJobId: number;
  recordingJobId: number | null;
  recordingStartedAt: number;
  lastSpaceRepeatAt: number;
  insertionPos: number;
  prefixText: string;
  suffixText: string;
}

export interface VoiceInputController {
  handleKey(key: KeyEvent): boolean;
  submitActiveTranscription(options?: SubmitVoiceTranscriptionOptions): boolean;
  recallSubmittedTranscription(target: UserMessage | QueuedMessage | null | undefined, fallbackText?: string): SubmittedVoiceTranscription | null;
  syncPromptEdit(previousBuffer: string): void;
  isBlockingMouse(): boolean;
  cleanup(keepSubmitted?: (submission: SubmittedVoiceTranscription, text: string) => void): void;
}

interface VoiceInputDeps {
  nativeAudioEnabled?: (buffer: string) => boolean;
  startRecorder?: () => VoiceRecorderLike;
  now?: () => number;
  submitPendingTranscription?: (placeholderText: string, options?: SubmitVoiceTranscriptionOptions) => SubmittedVoiceTranscription | null;
  completePendingTranscription?: (submission: SubmittedVoiceTranscription, finalText: string) => void;
  failPendingTranscription?: (submission: SubmittedVoiceTranscription, message: string, recovery: string) => void;
  recallPendingTranscription?: (submission: SubmittedVoiceTranscription) => void;
  shouldQueuePendingTranscription?: () => boolean;
  openPendingTranscriptionQueuePrompt?: (previewText: string) => void;
  cancelPendingTranscriptionQueuePrompt?: () => boolean;
  invalidateHistory?: () => void;
}

export function createVoiceInputController(
  state: RenderState,
  daemon: VoiceTranscribeClient,
  scheduleRender: () => void,
  deps: VoiceInputDeps = {},
): VoiceInputController {
  const startRecorder = deps.startRecorder
    ?? (() => VoiceRecorder.start({ note: message => log("info", message) }));
  const now = deps.now ?? (() => Date.now());
  const session: VoiceSession = {
    animationTimer: null,
    recorder: null,
    submitted: null,
    nextPromptJobId: 1,
    recordingJobId: null,
    recordingStartedAt: 0,
    lastSpaceRepeatAt: 0,
    insertionPos: 0,
    prefixText: "",
    suffixText: "",
  };

  // Track the exact text inserted by ASR. An edit inside it retires that
  // clip, while edits to the surrounding prompt just move its boundaries.
  function currentSpans(buffer: string): DictationSpan[] {
    const draft = state.voiceDraft;
    if (draft?.buffer === buffer && draft.convId === state.convId) return draft.spans;
    state.voiceDraft = undefined;
    return [];
  }

  function moveSpans(before: string, start: number, end: number, after: string): DictationSpan[] {
    const delta = after.length - before.length;
    const spans = currentSpans(before).filter(span => {
      if (span.end <= start) return true;
      if (span.start < end) return false;
      span.start += delta;
      span.end += delta;
      return true;
    });
    state.voiceDraft = { buffer: after, convId: state.convId, spans };
    return spans;
  }

  function isVoicePromptContext(): boolean {
    return state.panelFocus === "chat"
      && state.chatFocus === "prompt"
      && !state.queuePrompt
      && !state.editMessagePrompt
      && !state.search?.barOpen;
  }

  function isVoicePromptFocused(): boolean {
    return isVoicePromptContext() && state.vim.mode === "normal";
  }

  function isVoicePassthroughKey(key: KeyEvent): boolean {
    return key.type === "ctrl-c" || key.type === "ctrl-a"
      || key.type === "ctrl-r" || key.type === "ctrl-shift-r";
  }

  function stopVoiceAnimation(): void {
    if (!session.animationTimer) return;
    clearInterval(session.animationTimer);
    session.animationTimer = null;
  }

  function resetVoiceOverlay(): void {
    state.voicePrompt = null;
    state.voicePromptJobs = [];
    if (session.submitted) state.voiceMessage = null;
    stopVoiceAnimation();
    session.submitted = null;
    session.insertionPos = 0;
    session.prefixText = "";
    session.suffixText = "";
    session.recordingStartedAt = 0;
    session.recordingJobId = null;
    session.lastSpaceRepeatAt = 0;
  }

  function promptSpacingJobs(): VoicePromptState[] {
    return [...state.voicePromptJobs, ...(state.voicePrompt ? [state.voicePrompt] : [])];
  }

  function voicePrefixText(insertionPos: number, jobId?: number): string {
    return deriveVoicePrefixText(state.inputBuffer, insertionPos, promptSpacingJobs(), jobId);
  }

  function voiceSuffixText(insertionPos: number): string {
    return deriveVoiceSuffixText(state.inputBuffer, insertionPos);
  }

  function refreshVoiceSpacingAt(insertionPos: number): void {
    for (const voice of promptSpacingJobs()) {
      if (voice.insertionPos !== insertionPos) continue;
      voice.prefixText = voicePrefixText(voice.insertionPos, voice.id);
      voice.suffixText = voiceSuffixText(voice.insertionPos);
      if (state.voicePrompt === voice) {
        session.prefixText = voice.prefixText;
        session.suffixText = voice.suffixText;
      }
    }
  }

  function maybeStopVoiceRecordingFromIdle(): void {
    if (!session.recorder || state.voicePrompt?.phase !== "recording") return;
    const currentTime = now();
    if (currentTime - session.recordingStartedAt < VOICE_RECORDING_REPEAT_INITIAL_GRACE_MS) return;
    if (currentTime - session.lastSpaceRepeatAt < VOICE_RECORDING_REPEAT_IDLE_TIMEOUT_MS) return;
    void stopVoiceRecordingAndTranscribe();
  }

  function startVoiceAnimation(): void {
    if (session.animationTimer) return;
    session.animationTimer = setInterval(() => {
      const hasSubmittedJobs = !!session.submitted?.jobs.some(job => job.completedText === undefined);
      if (!state.voicePrompt && state.voicePromptJobs.length === 0 && !state.voiceMessage && !hasSubmittedJobs) {
        stopVoiceAnimation();
        return;
      }
      if (state.voicePrompt) {
        state.voicePrompt.frameIndex = (state.voicePrompt.frameIndex + 1) % VOICE_SPINNER_FRAMES.length;
      }
      for (const job of state.voicePromptJobs) {
        job.frameIndex = (job.frameIndex + 1) % VOICE_SPINNER_FRAMES.length;
      }
      if (state.voiceMessage) {
        state.voiceMessage.frameIndex = (state.voiceMessage.frameIndex + 1) % VOICE_SPINNER_FRAMES.length;
      }
      updateSubmittedPlaceholderText();
      maybeStopVoiceRecordingFromIdle();
      scheduleRender();
    }, VOICE_SPINNER_INTERVAL_MS);
  }

  function updateSubmittedMessageText(): void {
    if (!session.submitted) return;
    const text = renderSubmittedPreview(
      session.submitted.buffer,
      session.submitted.jobs,
    );
    session.submitted.submission.message.text = text;
    if (session.submitted.submission.queuedMessage) {
      session.submitted.submission.queuedMessage.text = text;
    }
    deps.invalidateHistory?.();
  }

  function completeNativeSubmission(submitted: SubmittedVoiceSession): void {
    const { submission, buffer, jobs } = submitted;
    const ordered = sortVoicePromptJobs(jobs);
    // A new recording inside an earlier transcript splits that text, so
    // keep the split phrase as text just as if the user had typed there.
    const parts = submitted.spans
      .filter(span => !ordered.some(job => span.start < job.insertionPos && job.insertionPos < span.end))
      .map(span => ({ ...span, text: voiceMarker(span.clip.id) }));
    for (const [index, job] of ordered.entries()) {
      const clip = job.clip!;
      const text = voicePromptSubmittedText(
        { ...job, completedText: voiceMarker(clip.id) }, includeVoicePromptSuffix(ordered, index),
      );
      parts.push({ start: job.insertionPos, end: job.insertionPos, clip, text });
    }
    // At a shared boundary pending insertions precede the existing text.
    parts.sort((a, b) => a.start - b.start || a.end - b.end);
    let cursor = 0;
    let text = "";
    for (const part of parts) {
      text += buffer.slice(cursor, part.start) + part.text;
      cursor = part.end;
    }
    submission.voiceClips = parts.map(part => part.clip);
    deps.completePendingTranscription?.(submission, (text + buffer.slice(cursor)).trim());
  }

  function maybeCompleteSubmittedTranscription(): void {
    const submitted = session.submitted;
    if (!submitted) return;
    if (submitted.nativeAudio && !submitted.failure) {
      if (submitted.jobs.some(job => !job.clip)) return;
      resetVoiceOverlay();
      completeNativeSubmission(submitted);
      scheduleRender();
      return;
    }
    if (submitted.jobs.some(job => job.completedText === undefined)) return;
    // A missing clip can reverse the meaning of the remaining words. Wait
    // for every other clip and return the whole draft for review.
    const finalText = renderSubmittedVoicePrompt(submitted.buffer, submitted.jobs, !submitted.failure);
    if (submitted.failure) deps.failPendingTranscription?.(submitted.submission, submitted.failure, finalText);
    else deps.completePendingTranscription?.(submitted.submission, finalText);
    resetVoiceOverlay();
    scheduleRender();
  }

  function renderSubmittedPreview(buffer: string, jobs: VoicePromptState[]): string {
    return expandMacros(renderSubmittedVoicePrompt(buffer, jobs), macroEnvironmentForState(state));
  }

  function activeTranscriptionPreviewText(): string {
    const frameIndex = state.voicePrompt?.frameIndex ?? 0;
    const activeJob: VoicePromptState | null = state.voicePrompt
      ? {
        ...state.voicePrompt,
        phase: "transcribing",
        frameIndex,
        insertionPos: session.insertionPos,
        prefixText: session.prefixText,
        suffixText: session.suffixText,
      }
      : null;
    const jobs = [
      ...state.voicePromptJobs,
      ...(activeJob ? [activeJob] : []),
    ].map(job => ({ ...job }));
    return renderSubmittedPreview(state.inputBuffer, jobs);
  }

  function applySubmittedJobTranscript(jobId: number | null, text: string): void {
    const submitted = session.submitted;
    if (!submitted || jobId === null) return;
    const job = submitted.jobs.find(item => item.id === jobId);
    if (!job) return;
    job.completedText = text;
    updateSubmittedMessageText();
    maybeCompleteSubmittedTranscription();
    scheduleRender();
  }

  function applyTranscriptionResult(jobId: number | null, text: string): void {
    if (jobId === null) return;
    const submitted = session.submitted;
    const job = (submitted?.jobs ?? state.voicePromptJobs).find(item => item.id === jobId);
    if (!job) return;
    if (job.clip && text.trim()) job.clip.transcript = text.trim();
    if (submitted) {
      if (text.trim()) applySubmittedJobTranscript(jobId, text);
      else failSubmittedJob(jobId, "No speech detected.");
      return;
    }
    if (!text.trim() && (state.queuePrompt || (job.clip && deps.nativeAudioEnabled?.(state.inputBuffer)))) {
      failPromptJob(jobId, "No speech detected.");
    } else {
      applyPromptTranscript(jobId, text);
    }
  }

  function failSubmittedJob(jobId: number | null, message: string): void {
    const submitted = session.submitted;
    if (!submitted || jobId === null) return;
    // A failed transcript cannot invalidate captured WAV audio. A failed
    // capture still returns the entire draft for review.
    const job = submitted.jobs.find(item => item.id === jobId);
    if (!job) return;
    if (submitted.nativeAudio && job.clip) {
      applySubmittedJobTranscript(jobId, UNTRANSCRIBED_VOICE);
      return;
    }
    delete job.clip;
    submitted.failure ??= message || "Voice transcription failed.";
    applySubmittedJobTranscript(jobId, "[dictation failed]");
  }

  function failTranscriptionJob(jobId: number | null, message: string): void {
    if (jobId === null) return;
    const submitted = session.submitted;
    if (submitted?.jobs.some(item => item.id === jobId)) {
      failSubmittedJob(jobId, message);
      return;
    }
    failPromptJob(jobId, message);
  }

  function removePromptJob(jobId: number): void {
    state.voicePromptJobs = state.voicePromptJobs.filter(item => item.id !== jobId);
  }

  function sortedPromptJobs(): VoicePromptState[] {
    return sortVoicePromptJobs(state.voicePromptJobs);
  }

  function shiftPromptJobsAfter(insertionPos: number, delta: number, sharedSuffix: number): void {
    for (const job of promptSpacingJobs()) {
      if (job.insertionPos < insertionPos) continue;
      job.insertionPos += job.insertionPos === insertionPos ? delta - sharedSuffix : delta;
      if (job === state.voicePrompt) session.insertionPos = job.insertionPos;
    }
    if (sharedSuffix) refreshVoiceSpacingAt(insertionPos + delta - sharedSuffix);
  }

  function flushCompletedPromptJobs(): void {
    let flushed = false;

    while (true) {
      const job = sortedPromptJobs().find(candidate => {
        if (candidate.completedText === undefined) return false;
        return !state.voicePromptJobs.some(other =>
          other.completedText === undefined
          && other.insertionPos === candidate.insertionPos
          && (other.id ?? 0) < (candidate.id ?? 0));
      });
      if (!job?.id) break;

      removePromptJob(job.id);
      const normalized = job.completedText?.trim() ?? "";
      if (!normalized) {
        refreshVoiceSpacingAt(job.insertionPos);
        flushed = true;
        continue;
      }

      const prevBuffer = state.inputBuffer;
      const prevCursor = state.cursorPos;
      pushUndo(state.undo, prevBuffer, prevCursor);
      // Commit the boundary before the typed suffix with the first clip.
      // Later clips (including one still recording) insert before that
      // space. Deleting or losing the last clip then keeps the words apart.
      const suffixText = job.suffixText ?? "";
      const sharedSuffix = suffixText && promptSpacingJobs().some(other => other.insertionPos === job.insertionPos)
        ? suffixText.length : 0;
      const next = insertVoiceTranscriptPreservingCursor(prevBuffer, prevCursor, job.insertionPos, normalized, job.prefixText ?? "", suffixText);
      const spans = moveSpans(prevBuffer, job.insertionPos, job.insertionPos, next.buffer);
      if (job.clip) {
        const start = job.insertionPos + (job.prefixText?.length ?? 0);
        spans.push({ start, end: start + normalized.length, clip: job.clip });
      }
      state.inputBuffer = next.buffer;
      state.cursorPos = next.cursorPos - (prevCursor === job.insertionPos ? sharedSuffix : 0);
      shiftPromptJobsAfter(job.insertionPos, next.buffer.length - prevBuffer.length, sharedSuffix);
      state.autocomplete = null;
      flushed = true;
    }

    if (flushed) scheduleRender();
  }

  function applyPromptTranscript(jobId: number, text: string): void {
    const job = state.voicePromptJobs.find(item => item.id === jobId);
    if (!job) {
      applySubmittedJobTranscript(jobId, text);
      return;
    }
    job.completedText = text;
    flushCompletedPromptJobs();
  }

  function failPromptJob(jobId: number, message: string): void {
    // A deleted clip's upload can finish during an unrelated submission.
    const job = state.voicePromptJobs.find(item => item.id === jobId);
    if (!job) return;
    if (job.clip && deps.nativeAudioEnabled?.(state.inputBuffer)) {
      applyPromptTranscript(jobId, UNTRANSCRIBED_VOICE);
      return;
    }
    // The user has already pressed Enter. An open timing picker must not
    // turn the remaining typed words into a send without this clip.
    if (deps.cancelPendingTranscriptionQueuePrompt?.()) {
      delete job.clip;
      applyPromptTranscript(jobId, "[dictation failed]");
      pushSystemMessage(state, `✗ Message not sent. Draft kept. ${message}`, theme.error);
      scheduleRender();
      return;
    }
    removePromptJob(jobId);
    // A later transcript may already be waiting for this slot to clear.
    refreshVoiceSpacingAt(job.insertionPos);
    flushCompletedPromptJobs();
    pushSystemMessage(state, `✗ ${message}`, theme.error);
    scheduleRender();
  }

  function deleteVoicePromptBeforeCursor(): boolean {
    const jobsAtCursor = sortVoicePromptJobs(state.voicePromptJobs)
      .filter(job => job.insertionPos === state.cursorPos);
    const job = jobsAtCursor.at(-1);
    if (!job?.id) return false;

    removePromptJob(job.id);
    refreshVoiceSpacingAt(job.insertionPos);
    scheduleRender();
    return true;
  }

  function updateSubmittedPlaceholderText(): void {
    if (!session.submitted) return;
    let changed = false;
    for (const job of session.submitted.jobs) {
      if (job.completedText === undefined) {
        job.frameIndex = (job.frameIndex + 1) % VOICE_SPINNER_FRAMES.length;
        changed = true;
      }
    }
    if (changed) updateSubmittedMessageText();
  }

  async function startVoiceRecording(insertionPos: number): Promise<void> {
    if (session.recorder || session.submitted || state.voiceMessage) return;

    try {
      session.recorder = startRecorder();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      pushSystemMessage(state, `✗ Voice capture failed: ${message}`, theme.error);
      scheduleRender();
      return;
    }

    session.insertionPos = insertionPos;
    const jobId = session.nextPromptJobId++;
    session.prefixText = voicePrefixText(insertionPos, jobId);
    session.suffixText = voiceSuffixText(insertionPos);
    session.recordingStartedAt = now();
    session.lastSpaceRepeatAt = session.recordingStartedAt;
    state.autocomplete = null;
    session.recordingJobId = jobId;
    state.voicePrompt = {
      id: jobId,
      phase: "recording",
      frameIndex: 0,
      insertionPos,
      prefixText: session.prefixText,
      suffixText: session.suffixText,
    };
    startVoiceAnimation();
    scheduleRender();
  }

  function enterTranscribingPhase(insertionPos: number): number | null {
    if (session.submitted) {
      state.voicePrompt = null;
      if (state.voiceMessage) {
        state.voiceMessage.phase = "transcribing";
        state.voiceMessage.frameIndex = 0;
        updateSubmittedPlaceholderText();
      }
      startVoiceAnimation();
      scheduleRender();
      return null;
    } else {
      const job: VoicePromptState = {
        id: state.voicePrompt?.id ?? session.nextPromptJobId++,
        phase: "transcribing",
        frameIndex: 0,
        insertionPos,
        prefixText: session.prefixText,
        suffixText: session.suffixText,
      };
      state.voicePrompt = null;
      state.voicePromptJobs.push(job);
      state.cursorPos = insertionPos;
      state.panelFocus = "chat";
      state.chatFocus = "prompt";
      state.autocomplete = null;
      startVoiceAnimation();
      scheduleRender();
      return job.id ?? null;
    }
  }

  function submitActiveTranscription(options: SubmitVoiceTranscriptionOptions = {}): boolean {
    if (session.submitted || !deps.submitPendingTranscription) return false;
    const nativeAudio = deps.nativeAudioEnabled?.(state.inputBuffer) ?? false;
    const completed = currentSpans(state.inputBuffer);
    if (!nativeAudio && (
      completed.some(span => !span.clip.transcript)
      || state.voicePromptJobs.some(job => job.completedText === UNTRANSCRIBED_VOICE && job.clip && !job.clip.transcript)
    )) {
      pushSystemMessage(state, "Message not sent. Enable native audio on a supported model or replace [voice] with text.", theme.warning);
      scheduleRender();
      return true;
    }
    if (!state.voicePrompt && state.voicePromptJobs.length === 0 && !(nativeAudio && completed.length)) return false;
    // A recalled failed capture can still be waiting behind an earlier
    // recording. It will never produce WAV bytes.
    if (nativeAudio && state.voicePromptJobs.some(job => job.completedText !== undefined && !job.clip)) {
      pushSystemMessage(state, "Message not sent. Review the failed recording in your draft.", theme.warning);
      scheduleRender();
      return true;
    }

    const buffer = state.inputBuffer;
    const insertionPos = session.insertionPos;
    const prefixText = session.prefixText;
    const suffixText = session.suffixText;
    const frameIndex = state.voicePrompt?.frameIndex ?? 0;
    const activeJob: VoicePromptState | null = state.voicePrompt
      ? { ...state.voicePrompt, phase: "transcribing", frameIndex, insertionPos, prefixText, suffixText }
      : null;
    const jobs = [
      ...state.voicePromptJobs,
      ...(activeJob ? [activeJob] : []),
    ].map(job => ({ ...job }));
    const pendingText = renderSubmittedPreview(buffer, jobs);
    const submission = deps.submitPendingTranscription(pendingText, options);
    if (!submission) return false;

    session.submitted = { submission, buffer, jobs, nativeAudio, spans: completed };
    state.voiceDraft = undefined;
    state.autocomplete = null;
    state.voicePrompt = null;
    state.voicePromptJobs = [];
    if (!state.voiceMessage || state.voiceMessage.message !== submission.message) {
      state.voiceMessage = { message: submission.message, phase: "transcribing", frameIndex };
    } else {
      state.voiceMessage.phase = "transcribing";
      state.voiceMessage.frameIndex = frameIndex;
    }
    updateSubmittedPlaceholderText();
    startVoiceAnimation();
    maybeCompleteSubmittedTranscription();
    scheduleRender();
    return true;
  }

  function recallSubmittedTranscription(target: UserMessage | QueuedMessage | null | undefined, fallbackText?: string): SubmittedVoiceTranscription | null {
    const submitted = session.submitted;
    if (!submitted) return null;
    const targetMessage = target && "role" in target ? target : undefined;
    const targetQueuedMessage = target && "convId" in target ? target : undefined;
    if (submitted.submission.convId !== state.convId || !editItemLooksLikePendingVoiceSubmission({
      message: targetMessage, queuedMessage: targetQueuedMessage, text: fallbackText ?? target?.text ?? "",
    }, submitted.submission)) return null;

    const quote = submitted.submission.message.metadata?.replyTo;
    if (quote && state.convId) state.replyTarget = { convId: state.convId, quote };
    state.voiceDraft = { buffer: submitted.buffer, convId: state.convId, spans: submitted.spans };
    state.inputBuffer = submitted.buffer;
    state.cursorPos = submitted.buffer.length;
    state.pendingImages = submitted.submission.images ? [...submitted.submission.images] : [];
    state.voicePrompt = null;
    state.voicePromptJobs = submitted.jobs.map(job => ({ ...job }));
    state.voiceMessage = null;
    state.autocomplete = null;
    session.submitted = null;
    removePendingVoiceEchoes(state, submitted.submission, {
      message: targetMessage,
      queuedMessage: targetQueuedMessage,
    });
    deps.recallPendingTranscription?.(submitted.submission);
    deps.invalidateHistory?.();
    focusPrompt(state);
    flushCompletedPromptJobs();
    if (state.voicePromptJobs.length > 0) {
      startVoiceAnimation();
    } else {
      stopVoiceAnimation();
    }
    scheduleRender();
    return submitted.submission;
  }

  async function stopVoiceRecordingAndTranscribe(): Promise<void> {
    const recorder = session.recorder;
    if (!recorder) return;
    session.recorder = null;

    const insertionPos = session.insertionPos;
    const recordingDurationMs = now() - session.recordingStartedAt;
    const recordingJobId = session.recordingJobId;

    const promptJobId = enterTranscribingPhase(insertionPos);

    // In particular on macOS, AVFoundation may still be discovering camera
    // devices when an accidental tap is released. Stopping ffmpeg at that point
    // can produce no output file and surface unrelated Continuity Camera
    // warnings as a capture failure. Discard known-too-short clips directly.
    if (recordingDurationMs < VOICE_MIN_RECORDING_MS) {
      recorder.abort();
      if (session.submitted) {
        failSubmittedJob(recordingJobId, "Recording too short.");
      } else if (promptJobId !== null) {
        removePromptJob(promptJobId);
        scheduleRender();
      }
      return;
    }

    // While the recorder closes, the job can move between submission and
    // prompt, or disappear entirely (deletion or an endpoint switch).
    const jobId = recordingJobId ?? promptJobId;
    const inSubmission = () => session.submitted?.jobs.some(job => job.id === jobId);
    const inPrompt = () => state.voicePromptJobs.some(job => job.id === jobId);
    let clip: RecordedVoiceClip | undefined;
    try {
      clip = await recorder.stop();
      const job = (session.submitted?.jobs ?? state.voicePromptJobs).find(item => item.id === jobId);
      if (!job) return;
      const base64 = clip.bytes.toString("base64");
      if (deps.nativeAudioEnabled) job.clip = { id: crypto.randomUUID(), base64 };
      const nativeAudio = session.submitted?.nativeAudio ?? deps.nativeAudioEnabled?.(state.inputBuffer);
      // Enter before capture closed: dispatch just one upload, especially over
      // SSH. The receiving daemon starts ASR alongside the model request.
      if (session.submitted?.nativeAudio && !session.submitted.failure && session.submitted.jobs.every(item => item.clip)) {
        maybeCompleteSubmittedTranscription();
        return;
      }
      daemon.transcribeAudio(
        base64,
        clip.mimeType,
        text => applyTranscriptionResult(jobId, text),
        message => failTranscriptionJob(jobId, message),
        nativeAudio ? job.clip?.id : undefined,
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const message = `Voice ${clip ? "transcription" : "capture"} failed: ${reason}`;
      if (inSubmission()) failSubmittedJob(jobId, message);
      else if (jobId !== null && inPrompt()) failPromptJob(jobId, message);
    }
    if (inSubmission()) maybeCompleteSubmittedTranscription();
  }

  function cleanup(keepSubmitted?: (submission: SubmittedVoiceTranscription, text: string) => void): void {
    // Switching daemons cancels the old uploads, including ASR that ran
    // locally. Keep the typed text and completed jobs in their exact slots.
    if (keepSubmitted && session.submitted) {
      const { submission, buffer, jobs } = session.submitted;
      const interrupted = jobs.map(job => job.completedText !== undefined
        ? job : { ...job, completedText: "[dictation failed]" });
      keepSubmitted(submission, renderSubmittedVoicePrompt(buffer, interrupted, false));
    }
    if (session.recorder) {
      session.recorder.abort();
      session.recorder = null;
    }
    state.voiceDraft = undefined;
    resetVoiceOverlay();
  }

  function syncPromptEdit(previousBuffer: string): void {
    const voices = [...state.voicePromptJobs, ...(state.voicePrompt?.phase === "transcribing" ? [state.voicePrompt] : [])];
    const spans = state.voiceDraft?.spans;
    if (!voices.length && !spans?.length) return;
    const nextBuffer = state.inputBuffer;
    if (previousBuffer === nextBuffer) return;

    let prefix = 0;
    const minLength = Math.min(previousBuffer.length, nextBuffer.length);
    while (prefix < minLength && previousBuffer[prefix] === nextBuffer[prefix]) prefix++;

    let suffix = 0;
    while (
      suffix < previousBuffer.length - prefix
      && suffix < nextBuffer.length - prefix
      && previousBuffer[previousBuffer.length - 1 - suffix] === nextBuffer[nextBuffer.length - 1 - suffix]
    ) {
      suffix++;
    }

    const oldEditStart = prefix;
    const oldEditEnd = previousBuffer.length - suffix;
    const oldEditLength = oldEditEnd - oldEditStart;
    const newEditLength = nextBuffer.length - prefix - suffix;

    if (spans?.length) moveSpans(previousBuffer, oldEditStart, oldEditEnd, nextBuffer);
    for (const voice of voices) {
      if (oldEditStart > voice.insertionPos) continue;
      if (oldEditStart === voice.insertionPos) {
        voice.suffixText = voiceSuffixText(voice.insertionPos);
        if (state.voicePrompt === voice) session.suffixText = voice.suffixText;
        continue;
      }
      if (oldEditEnd <= voice.insertionPos) {
        voice.insertionPos += newEditLength - oldEditLength;
      } else {
        voice.insertionPos = oldEditStart + newEditLength;
      }
      voice.insertionPos = Math.max(0, Math.min(nextBuffer.length, voice.insertionPos));
      voice.prefixText = voicePrefixText(voice.insertionPos, voice.id);
      voice.suffixText = voiceSuffixText(voice.insertionPos);
      if (state.voicePrompt === voice) {
        session.insertionPos = voice.insertionPos;
        session.prefixText = voice.prefixText;
        session.suffixText = voice.suffixText;
      }
    }
  }

  function handleKey(key: KeyEvent): boolean {
    // The main key dispatcher ignores release events, but voice input runs first
    // so it can see the space release that ends hold-to-talk recording.  Do not
    // let other key releases act as fresh commands: after Ctrl-W recalls a
    // still-transcribing job to the prompt, a terminal-reported Enter release can
    // otherwise immediately submit it back into chat history, producing the
    // visible prompt→history flicker.
    if (key.event === "release" && !(session.recorder && key.type === "char" && key.char === " ")) {
      return false;
    }

    if (session.recorder) {
      if (key.type === "char" && key.char === " ") {
        if (key.event === "release") {
          void stopVoiceRecordingAndTranscribe();
          return true;
        }
        session.lastSpaceRepeatAt = now();
        return true;
      }
      if (isVoicePassthroughKey(key)) return false;
      if (key.type === "enter") {
        submitActiveTranscription(
          deps.shouldQueuePendingTranscription?.()
            ? { queueTiming: "message-end" }
            : undefined,
        );
        void stopVoiceRecordingAndTranscribe();
        return true;
      }
      void stopVoiceRecordingAndTranscribe();
      return true;
    }

    if (key.type === "enter" && isVoicePromptContext()) {
      if (!state.voicePromptJobs.length) {
        const completed = currentSpans(state.inputBuffer);
        if (!completed.length || (!deps.nativeAudioEnabled?.(state.inputBuffer) && completed.every(span => span.clip.transcript))) {
          return false;
        }
      }
      if (deps.shouldQueuePendingTranscription?.() && deps.openPendingTranscriptionQueuePrompt) {
        state.autocomplete = null;
        deps.openPendingTranscriptionQueuePrompt(activeTranscriptionPreviewText());
        scheduleRender();
        return true;
      }
      // A refused submission leaves the jobs in the prompt. Consume Enter
      // so it cannot submit just the typed part through the normal path.
      submitActiveTranscription();
      return true;
    }

    if (key.type === "backspace" && state.voicePromptJobs.length > 0 && isVoicePromptContext()) {
      if (deleteVoicePromptBeforeCursor()) return true;
    }

    if (!isVoicePromptFocused()) return false;
    if (key.type !== "char" || key.char !== " ") return false;
    if (key.event === "release") return true;

    void startVoiceRecording(resolveVoiceInsertionPos(state.inputBuffer, state.cursorPos));
    return true;
  }

  function isBlockingMouse(): boolean {
    return !!session.recorder;
  }

  return {
    handleKey,
    submitActiveTranscription,
    recallSubmittedTranscription,
    syncPromptEdit,
    isBlockingMouse,
    cleanup,
  };
}
