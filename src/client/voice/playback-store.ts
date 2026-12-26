/**
 * Playback store (docs/144).
 *
 * Owns the single `HTMLAudioElement` invariant: at most one turn plays at
 * a time, backed by one audio element. Pressing Play on a new turn stops
 * and frees the previous one. Synthesized audio blobs are cached per
 * `(turnId, voice, speed)` so re-pressing Play is instant and doesn't
 * re-hit the TTS endpoint.
 */

import { create } from "zustand";
import { useSettingsStore } from "../stores/settings-store.js";
import { playableSpeed } from "../../server/shared/voice-catalog.js";

export type PlaybackState = "idle" | "loading" | "playing" | "paused" | "error";

interface PlaybackStore {
  playingTurnId: string | null;
  state: PlaybackState;
  positionMs: number;
  durationMs: number;
  errorMessage: string | null;
  /** `autoplay`: nobody pressed Play, so a browser block is not an error (docs/163-voice-notes). */
  play: (turnId: string, text: string, opts?: { autoplay?: boolean }) => Promise<void>;
  pause: () => void;
  resume: () => void;
  stop: () => void;
}

let audioEl: HTMLAudioElement | null = null;
/** The newest `play()` or `stop()`; an older `play()` that settles late must change nothing. */
let currentRequest = 0;
const blobCache = new Map<string, string>();

const MAX_CACHED_BLOBS = 32;

function cacheKey(turnId: string, voice: string, speed: number): string {
  return `${turnId}:${voice}:${speed}`;
}

function rememberBlobUrl(key: string, url: string): void {
  blobCache.set(key, url);
  while (blobCache.size > MAX_CACHED_BLOBS) {
    const oldestKey = blobCache.keys().next().value;
    if (oldestKey === undefined) break;
    const stale = blobCache.get(oldestKey);
    if (stale) URL.revokeObjectURL(stale);
    blobCache.delete(oldestKey);
  }
}

function forgetBlobUrl(key: string): void {
  const url = blobCache.get(key);
  if (url) URL.revokeObjectURL(url);
  blobCache.delete(key);
}

export const usePlaybackStore = create<PlaybackStore>((set, get) => {
  function teardownAudio(): void {
    if (audioEl) {
      audioEl.ontimeupdate = null;
      audioEl.onloadedmetadata = null;
      audioEl.onended = null;
      audioEl.onerror = null;
      audioEl.pause();
      audioEl = null;
    }
  }

  function attachListeners(el: HTMLAudioElement, key: string): void {
    el.onloadedmetadata = () => {
      set({ durationMs: Number.isFinite(el.duration) ? el.duration * 1000 : 0 });
    };
    el.ontimeupdate = () => {
      set({ positionMs: el.currentTime * 1000 });
    };
    el.onended = () => {
      teardownAudio();
      set({ state: "idle", playingTurnId: null, positionMs: 0 });
    };
    el.onerror = () => {
      forgetBlobUrl(key);
      teardownAudio();
      set({ state: "error", errorMessage: "Playback failed" });
    };
  }

  return {
    playingTurnId: null,
    state: "idle",
    positionMs: 0,
    durationMs: 0,
    errorMessage: null,

    play: async (turnId, text, opts) => {
      const { ttsProvider, ttsVoice, ttsSpeed: storedSpeed } = useSettingsStore.getState();
      const ttsSpeed = playableSpeed(ttsProvider, storedSpeed);
      const request = ++currentRequest;
      const superseded = () => request !== currentRequest;
      const fail = () => { set({ state: "error", errorMessage: "Couldn't play — try again" }); };

      teardownAudio();
      set({ state: "loading", playingTurnId: turnId, positionMs: 0, durationMs: 0, errorMessage: null });

      const key = cacheKey(turnId, `${ttsProvider}:${ttsVoice}`, ttsSpeed);
      let url = blobCache.get(key);
      if (url) {

        blobCache.delete(key);
        blobCache.set(key, url);
      }

      if (!url) {
        try {
          const res = await fetch("/api/voice/speak", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text, voice: ttsVoice, speed: ttsSpeed, provider: ttsProvider }),
          });
          if (res.status === 204) {
            if (superseded()) return;
            set({ state: "idle", playingTurnId: null });
            return;
          }
          if (!res.ok) {
            let detail = "";
            try { detail = ((await res.json()) as { error?: string }).error ?? ""; } catch { /* ignore */ }
            console.error(`Voice speak failed (${res.status})`, detail);
            if (!superseded()) fail();
            return;
          }
          const blob = await res.blob();
          if (superseded()) return;
          url = URL.createObjectURL(blob);
          rememberBlobUrl(key, url);
        } catch (err) {
          console.error("Voice speak error", err);
          if (!superseded()) fail();
          return;
        }
      }

      const el = new Audio(url);
      audioEl = el;
      attachListeners(el, key);
      try {
        await el.play();
        if (!superseded()) set({ state: "playing" });
      } catch (err) {
        if (superseded()) return;
        console.error("Audio play() rejected", err);
        teardownAudio();
        const blocked = err instanceof DOMException && err.name === "NotAllowedError";
        if (!blocked) forgetBlobUrl(key);
        if (blocked && opts?.autoplay) {
          set({ state: "idle", playingTurnId: null });
          return;
        }
        fail();
      }
    },

    pause: () => {
      if (audioEl && get().state === "playing") {
        audioEl.pause();
        set({ state: "paused" });
      }
    },

    resume: () => {
      if (audioEl && get().state === "paused") {
        const el = audioEl;
        set({ state: "playing" });
        el.play().catch((err: unknown) => {
          // `pause()` rejects a pending play() with an AbortError.
          if (audioEl !== el || (err instanceof DOMException && err.name === "AbortError")) return;
          console.error("Audio play() rejected", err);
          teardownAudio();
          set({ state: "error", errorMessage: "Couldn't play — try again" });
        });
      }
    },

    stop: () => {
      currentRequest++;
      teardownAudio();
      set({ state: "idle", playingTurnId: null, positionMs: 0, durationMs: 0 });
    },
  };
});
