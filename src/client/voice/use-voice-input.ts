/**
 * Push-to-talk dictation (docs/144). Consumers get the transcript through `onTranscript` and
 * must only put it into a draft: the user reviews dictated text before it is sent.
 */

// eslint-disable-next-line no-restricted-imports -- global keyboard + media lifecycle with cleanup
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { startCapture, MicPermissionError, type ActiveCapture } from "./capture.js";
import { draftKeyOf, transcriptOrigin, type TranscriptOrigin } from "./draft-transcripts.js";
import { useEventListener, useEventListeners } from "../hooks/useEventListener.js";

export type VoiceInputState = "idle" | "recording" | "transcribing" | "error";

const MIN_RECORDING_MS = 250;

const PTT_MODIFIERS = ["mod", "ctrl", "cmd", "meta", "alt", "opt", "shift"];

function normalizeKey(key: string): string {
  const k = key.toLowerCase();
  if (k === " " || k === "spacebar") return "space";
  return k;
}

export function eventMatchesPtt(e: KeyboardEvent, hotkey: string): boolean {
  const parts = hotkey.toLowerCase().split("+").map((p) => p.trim()).filter(Boolean);
  const key = parts.find((p) => !PTT_MODIFIERS.includes(p));
  if (!key) return false;
  const wantsMod = parts.includes("mod");
  const wantsCtrl = parts.includes("ctrl");
  const wantsMeta = parts.includes("cmd") || parts.includes("meta");
  const wantsAlt = parts.includes("alt") || parts.includes("opt");
  const wantsShift = parts.includes("shift");

  const modOk = wantsMod ? e.ctrlKey || e.metaKey : (!e.ctrlKey || wantsCtrl) && (!e.metaKey || wantsMeta);
  return (
    modOk &&
    e.ctrlKey === (wantsCtrl || (wantsMod && e.ctrlKey)) &&
    e.metaKey === (wantsMeta || (wantsMod && e.metaKey)) &&
    e.altKey === wantsAlt &&
    e.shiftKey === wantsShift &&
    normalizeKey(e.key) === key
  );
}

/** The release of any key of the hotkey. Fingers lift in any order, so the rest need not be held still. */
function isPttRelease(e: KeyboardEvent, hotkey: string): boolean {
  const parts = hotkey.toLowerCase().split("+").map((p) => p.trim());
  const key = normalizeKey(e.key);
  if (key === "control") return parts.includes("ctrl") || parts.includes("mod");
  if (key === "meta") return parts.some((p) => p === "cmd" || p === "meta" || p === "mod");
  if (key === "alt") return parts.includes("alt") || parts.includes("opt");
  return parts.includes(key);
}

export interface UseVoiceInputOptions {

  enabled: boolean;

  hotkey?: string;

  cleanup?: boolean;

  language?: string;

  sttProvider?: string;

  sessionId?: string;

  /** Called instead of the subscribers when the composer unmounted before the transcript arrived. */
  onOrphanTranscript?: (text: string, origin: TranscriptOrigin) => void;
}

export interface VoiceInputApi {
  state: VoiceInputState;
  elapsedMs: number;
  errorMessage: string | null;

  cleanupWarning: string | null;
  /**
   * True only in the error state, when the failure happened *after* the audio
   * was captured (a transcription failure) so the same recording can be resent
   * via `retryTranscription` without the user re-speaking. False for failures
   * with no usable audio (mic permission denied, capture never started), where
   * the only recovery is to record again.
   */
  canRetryTranscription: boolean;
  /** `hotkeyHeld`: the push-to-talk key opened this composer and is still down, so its release stops the recording. */
  startRecording: (opts?: { hotkeyHeld?: boolean }) => void;
  stopRecording: () => void;

  cancelRecording: () => void;

  retryTranscription: () => void;

  onTranscript: (cb: (text: string, origin?: TranscriptOrigin) => void) => () => void;
  dismissError: () => void;

  dismissCleanupWarning: () => void;
}

interface TranscribeResponse {
  text: string;
  rawText: string;
  cleanupErrorCode?: string;
}

function formatTranscribeError(detail?: string): string {
  const trimmed = detail?.trim();
  return trimmed || "Couldn't transcribe — try again";
}

export function useVoiceInput(options: UseVoiceInputOptions): VoiceInputApi {
  const { enabled, hotkey, cleanup = true, language, sttProvider, sessionId, onOrphanTranscript } = options;

  const [state, setState] = useState<VoiceInputState>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [cleanupWarning, setCleanupWarning] = useState<string | null>(null);
  const [canRetryTranscription, setCanRetryTranscription] = useState(false);

  // Kept for a resend. A session switch does not clear it, because the origin says where the text belongs.
  const pendingAudioRef = useRef<{ blob: Blob; mimeType: string; origin: TranscriptOrigin } | null>(null);
  const captureRef = useRef<(ActiveCapture & { origin: TranscriptOrigin }) | null>(null);
  // Set while the browser has not granted the microphone yet. Clearing it drops the request; `cancelled`
  // does too, but a second start can still take the request over.
  const pendingStartRef = useRef<{ origin: TranscriptOrigin; cancelled: boolean } | null>(null);
  const pttHeldRef = useRef(false);
  const subscribersRef = useRef<Set<(text: string, origin?: TranscriptOrigin) => void>>(new Set());
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startedAtRef = useRef(0);

  const cfgRef = useRef({ cleanup, language, sttProvider });
  cfgRef.current = { cleanup, language, sttProvider };

  // The committed session: while a navigation is rendering, the user still sees and dictates into the old one.
  const sessionIdRef = useRef(sessionId);
  useLayoutEffect(() => { sessionIdRef.current = sessionId; }, [sessionId]);
  const onOrphanTranscriptRef = useRef(onOrphanTranscript);
  onOrphanTranscriptRef.current = onOrphanTranscript;

  const clearTimers = useCallback(() => {
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
  }, []);

  const emitTranscript = useCallback((text: string, origin: TranscriptOrigin) => {
    if (subscribersRef.current.size === 0) onOrphanTranscriptRef.current?.(text, origin);
    for (const cb of subscribersRef.current) cb(text, origin);
  }, []);

  const transcribe = useCallback(async (blob: Blob, mimeType: string, origin: TranscriptOrigin) => {
    setState("transcribing");

    pendingAudioRef.current = { blob, mimeType, origin };
    try {
      const form = new FormData();
      form.append("audio", blob, "audio");
      form.append("cleanup", String(cfgRef.current.cleanup));
      if (cfgRef.current.language) form.append("language", cfgRef.current.language);
      if (cfgRef.current.sttProvider) form.append("sttProvider", cfgRef.current.sttProvider);

      form.append("mimeType", mimeType);

      const res = await fetch("/api/voice/transcribe", { method: "POST", body: form });
      if (!res.ok) {
        let detail = "";
        try { detail = ((await res.json()) as { error?: string }).error ?? ""; } catch { /* ignore */ }
        console.error(`Voice transcribe failed (${res.status})`, detail);
        setErrorMessage(formatTranscribeError(detail));
        setCanRetryTranscription(true);
        setState("error");
        return;
      }
      const data = (await res.json()) as TranscribeResponse;
      if (data.cleanupErrorCode && cfgRef.current.cleanup && draftKeyOf(origin) === sessionIdRef.current) {
        setCleanupWarning("Cleanup unavailable — inserted raw transcript");
      } else {
        setCleanupWarning(null);
      }
      const text = (data.text ?? "").trim();
      if (text) emitTranscript(text, origin);
      pendingAudioRef.current = null;
      setCanRetryTranscription(false);
      setState("idle");
    } catch (err) {
      console.error("Voice transcribe error", err);
      const detail = err instanceof Error ? `Couldn't transcribe: ${err.message}` : undefined;
      setErrorMessage(formatTranscribeError(detail));
      setCanRetryTranscription(true);
      setState("error");
    }
  }, [emitTranscript]);

  const retryTranscription = useCallback(() => {
    const pending = pendingAudioRef.current;
    if (!pending) return;
    setErrorMessage(null);
    void transcribe(pending.blob, pending.mimeType, pending.origin);
  }, [transcribe]);

  const finishRecording = useCallback(async () => {
    const capture = captureRef.current;
    if (!capture) return;
    captureRef.current = null;
    clearTimers();
    const duration = Date.now() - startedAtRef.current;
    if (duration < MIN_RECORDING_MS) {
      capture.abort();
      setState("idle");
      setElapsedMs(0);
      return;
    }
    try {
      const result = await capture.stop();
      setElapsedMs(0);
      await transcribe(result.blob, result.mimeType, capture.origin);
    } catch (err) {
      console.error("Voice capture stop failed", err);
      setState("idle");
      setElapsedMs(0);
    }
  }, [clearTimers, transcribe]);

  const startRecording = useCallback((opts?: { hotkeyHeld?: boolean }) => {
    if (!enabled) return;
    // A clicked start also forgets a held key whose release was never seen.
    if (opts?.hotkeyHeld || !captureRef.current) pttHeldRef.current = !!opts?.hotkeyHeld;
    if (captureRef.current) return;
    if (state === "transcribing") return;
    if (pendingStartRef.current) {
      pendingStartRef.current.cancelled = false;
      startedAtRef.current = Date.now();
      return;
    }
    setErrorMessage(null);
    setCleanupWarning(null);

    pendingAudioRef.current = null;
    setCanRetryTranscription(false);

    startedAtRef.current = Date.now();
    const origin = transcriptOrigin(sessionIdRef.current);
    const start = { origin, cancelled: false };
    pendingStartRef.current = start;
    void (async () => {
      try {
        const capture = await startCapture();

        if (pendingStartRef.current !== start) { capture.abort(); return; }
        pendingStartRef.current = null;
        if (start.cancelled || draftKeyOf(origin) !== sessionIdRef.current) {
          capture.abort();
          setState((s) => (s === "error" ? "idle" : s));
          return;
        }
        captureRef.current = { ...capture, origin };
        setState("recording");
        setElapsedMs(0);
        timerRef.current = setInterval(() => {
          setElapsedMs(Date.now() - startedAtRef.current);
        }, 200);
      } catch (err) {
        if (pendingStartRef.current !== start) return;
        pendingStartRef.current = null;
        const msg = err instanceof MicPermissionError ? err.message : "Could not start recording";
        setErrorMessage(msg);
        setState("error");
      }
    })();
  }, [enabled, state]);

  const stopRecording = useCallback(() => {
    if (pendingStartRef.current) pendingStartRef.current.cancelled = true;
    if (!captureRef.current) return;
    void finishRecording();
  }, [finishRecording]);

  const abortRecording = useCallback(() => {
    const capture = captureRef.current;
    captureRef.current = null;
    // A start has already cleared the message of an earlier error, so its state must go too.
    const wasStarting = pendingStartRef.current !== null;
    pendingStartRef.current = null;
    clearTimers();
    if (capture) capture.abort();
    setElapsedMs(0);
    setState((s) => (s === "recording" || (wasStarting && s === "error") ? "idle" : s));
  }, [clearTimers]);

  const onTranscript = useCallback((cb: (text: string, origin?: TranscriptOrigin) => void) => {
    subscribersRef.current.add(cb);
    return () => { subscribersRef.current.delete(cb); };
  }, []);

  const dismissError = useCallback(() => {
    setErrorMessage(null);
    pendingAudioRef.current = null;
    setCanRetryTranscription(false);
    setState((s) => (s === "error" ? "idle" : s));
  }, []);

  const dismissCleanupWarning = useCallback(() => {
    setCleanupWarning(null);
  }, []);

  const pttTarget = enabled && hotkey ? window : null;
  useEventListener(pttTarget, "keydown", (e) => {
    if (e.repeat) return;                                              
    if (!hotkey || !eventMatchesPtt(e, hotkey)) return;
    e.preventDefault();
    startRecording({ hotkeyHeld: true });
  });
  useEventListener(pttTarget, "keyup", (e) => {
    if (!pttHeldRef.current || !hotkey || !isPttRelease(e, hotkey)) return;
    pttHeldRef.current = false;
    e.preventDefault();
    stopRecording();
  });

  useEventListeners([
    {
      target: enabled ? window : null,
      type: "blur",
      handler: () => {
        if (document.activeElement instanceof HTMLIFrameElement) return;
        // The release of a held key is lost now. A clicked start stays: the permission prompt can
        // itself take the focus.
        const held = pttHeldRef.current;
        pttHeldRef.current = false;
        if (held || captureRef.current) stopRecording();
      },
    },
    {
      target: enabled ? document : null,
      type: "visibilitychange",
      handler: () => {
        if (!document.hidden) return;
        pttHeldRef.current = false;
        stopRecording();
      },
    },
  ]);

  // eslint-disable-next-line no-restricted-syntax -- abort capture when the active session changes
  useEffect(() => {
    const start = pendingStartRef.current;
    abortRecording();
    // The new-session draft was sent, so a microphone request made in it goes along to its session.
    if (start && draftKeyOf(start.origin) === sessionId) pendingStartRef.current = start;
    setCleanupWarning(null);
  }, [sessionId, abortRecording]);

  // eslint-disable-next-line no-restricted-syntax -- turning voice input off removes every control that could stop the capture
  useEffect(() => {
    if (!enabled) abortRecording();
  }, [enabled, abortRecording]);

  // eslint-disable-next-line no-restricted-syntax -- release MediaRecorder/timers on unmount
  useEffect(() => () => {
    clearTimers();
    captureRef.current?.abort();
    captureRef.current = null;
    pendingStartRef.current = null;
  }, [clearTimers]);

  const resendGoesElsewhere = canRetryTranscription && pendingAudioRef.current !== null
    && draftKeyOf(pendingAudioRef.current.origin) !== sessionId;

  return {
    state,
    elapsedMs,
    errorMessage: errorMessage !== null && resendGoesElsewhere
      ? `${errorMessage} (Resend puts the text in the session where you recorded it.)`
      : errorMessage,
    cleanupWarning,
    canRetryTranscription,
    startRecording,
    stopRecording,
    cancelRecording: abortRecording,
    retryTranscription,
    onTranscript,
    dismissError,
    dismissCleanupWarning,
  };
}
