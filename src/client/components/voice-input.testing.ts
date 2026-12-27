import { vi } from "vitest";
import type { VoiceInputApi } from "../voice/use-voice-input.js";

/** Test-only: an idle `VoiceInputApi` whose actions are spies. */
export function makeVoice(overrides: Partial<VoiceInputApi> = {}): VoiceInputApi {
  return {
    state: "idle",
    elapsedMs: 0,
    errorMessage: null,
    cleanupWarning: null,
    canRetryTranscription: false,
    startRecording: vi.fn(),
    stopRecording: vi.fn(),
    cancelRecording: vi.fn(),
    retryTranscription: vi.fn(),
    onTranscript: vi.fn(() => () => {}),
    dismissError: vi.fn(),
    dismissCleanupWarning: vi.fn(),
    ...overrides,
  };
}
