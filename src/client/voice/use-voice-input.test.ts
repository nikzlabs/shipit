import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

async function flushMicrotasks(): Promise<void> {
  await act(async () => {

    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
}

interface FakeCapture {
  stop: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
}

let lastCapture: FakeCapture | null = null;
let startCaptureImpl: () => Promise<FakeCapture>;

vi.mock("./capture.js", () => ({
  startCapture: () => startCaptureImpl(),
  MicPermissionError: class extends Error {
    constructor(message: string) {
      super(message);
      this.name = "MicPermissionError";
    }
  },
}));

import { useVoiceInput, eventMatchesPtt } from "./use-voice-input.js";

import { MicPermissionError } from "./capture.js";
import { promoteDraft } from "./draft-transcripts.js";

function makeFakeCapture(blob = new Blob(["audio"], { type: "audio/webm" })): FakeCapture {
  const cap: FakeCapture = {
    stop: vi.fn().mockResolvedValue({ blob, mimeType: "audio/webm" }),
    abort: vi.fn(),
  };
  lastCapture = cap;
  return cap;
}

function jsonResponse(body: unknown, init: { ok?: boolean; status?: number } = {}): Response {
  const ok = init.ok ?? true;
  return {
    ok,
    status: init.status ?? (ok ? 200 : 500),
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

function keyEvent(opts: Partial<KeyboardEvent> & { key: string }): KeyboardEvent {
  return {
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    ...opts,
  } as KeyboardEvent;
}

describe("eventMatchesPtt", () => {
  it("matches a held ctrl+shift+space event", () => {
    const e = keyEvent({ key: " ", ctrlKey: true, shiftKey: true });
    expect(eventMatchesPtt(e, "ctrl+shift+space")).toBe(true);
  });

  it("rejects when a required modifier is missing", () => {
    const e = keyEvent({ key: " ", ctrlKey: true });            
    expect(eventMatchesPtt(e, "ctrl+shift+space")).toBe(false);
  });

  it("rejects when an extra modifier is held", () => {
    const e = keyEvent({ key: " ", ctrlKey: true, shiftKey: true, altKey: true });
    expect(eventMatchesPtt(e, "ctrl+shift+space")).toBe(false);
  });

  it("treats 'mod' as either ctrl or meta", () => {
    expect(eventMatchesPtt(keyEvent({ key: "k", ctrlKey: true }), "mod+k")).toBe(true);
    expect(eventMatchesPtt(keyEvent({ key: "k", metaKey: true }), "mod+k")).toBe(true);
    expect(eventMatchesPtt(keyEvent({ key: "k" }), "mod+k")).toBe(false);
  });

  it("normalizes space / spacebar key naming", () => {
    expect(eventMatchesPtt(keyEvent({ key: " " }), "space")).toBe(true);
    expect(eventMatchesPtt(keyEvent({ key: "Spacebar" }), "space")).toBe(true);
    expect(eventMatchesPtt(keyEvent({ key: "a" }), "space")).toBe(false);
  });

  it("returns false for a hotkey with no non-modifier key", () => {
    expect(eventMatchesPtt(keyEvent({ key: "Control", ctrlKey: true }), "ctrl")).toBe(false);
  });
});

describe("useVoiceInput", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    lastCapture = null;
    startCaptureImpl = () => Promise.resolve(makeFakeCapture());
    fetchMock = vi.fn().mockResolvedValue(jsonResponse({ text: "hello", rawText: "hello" }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("is inert when enabled is false — startRecording does nothing", async () => {
    const startSpy = vi.fn(() => Promise.resolve(makeFakeCapture()));
    startCaptureImpl = startSpy;

    const { result } = renderHook(() => useVoiceInput({ enabled: false }));
    act(() => result.current.startRecording());
    await act(async () => { await Promise.resolve(); });

    expect(startSpy).not.toHaveBeenCalled();
    expect(result.current.state).toBe("idle");
  });

  it("runs the full happy path: record → stop after MIN_RECORDING_MS → transcribe", async () => {
    const { result } = renderHook(() => useVoiceInput({ enabled: true, cleanup: true }));

    const received: string[] = [];
    act(() => { result.current.onTranscript((t) => received.push(t)); });

    act(() => { result.current.startRecording(); });
    await flushMicrotasks();
    expect(result.current.state).toBe("recording");

    await act(async () => { vi.advanceTimersByTime(300); });

    act(() => { result.current.stopRecording(); });
    await flushMicrotasks();

    expect(result.current.state).toBe("idle");
    expect(lastCapture?.stop).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/voice/transcribe", expect.objectContaining({ method: "POST" }));
    const request = fetchMock.mock.calls[0][1] as RequestInit;
    expect(request.headers).toBeUndefined();
    const form = request.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.has("apiKey")).toBe(false);
    expect(form.has("key")).toBe(false);
    expect(form.has("authorization")).toBe(false);
    expect(received).toEqual(["hello"]);
  });

  it("aborts and emits nothing on a too-short press (< MIN_RECORDING_MS)", async () => {
    const { result } = renderHook(() => useVoiceInput({ enabled: true }));
    const received: string[] = [];
    act(() => { result.current.onTranscript((t) => received.push(t)); });

    act(() => { result.current.startRecording(); });
    await flushMicrotasks();
    expect(result.current.state).toBe("recording");

    await act(async () => { vi.advanceTimersByTime(50); });
    act(() => { result.current.stopRecording(); });
    await flushMicrotasks();

    expect(lastCapture?.abort).toHaveBeenCalledTimes(1);
    expect(lastCapture?.stop).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(received).toEqual([]);
    expect(result.current.state).toBe("idle");
  });

  it("sets state 'error' and emits nothing when transcribe responds !ok", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: "boom" }, { ok: false, status: 500 }));
    const { result } = renderHook(() => useVoiceInput({ enabled: true }));
    const received: string[] = [];
    act(() => { result.current.onTranscript((t) => received.push(t)); });

    act(() => { result.current.startRecording(); });
    await flushMicrotasks();
    expect(result.current.state).toBe("recording");
    await act(async () => { vi.advanceTimersByTime(300); });
    act(() => { result.current.stopRecording(); });
    await flushMicrotasks();

    expect(result.current.state).toBe("error");
    expect(result.current.errorMessage).toBe("boom");
    expect(received).toEqual([]);
  });

  it("falls back to the generic transcription error when the response has no detail", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: () => Promise.reject(new Error("bad json")) });
    const { result } = renderHook(() => useVoiceInput({ enabled: true }));

    act(() => { result.current.startRecording(); });
    await flushMicrotasks();
    await act(async () => { vi.advanceTimersByTime(300); });
    act(() => { result.current.stopRecording(); });
    await flushMicrotasks();

    expect(result.current.state).toBe("error");
    expect(result.current.errorMessage).toBe("Couldn't transcribe — try again");
  });

  it("retains the audio after a transcribe failure and resends it verbatim on retry", async () => {
    // First transcribe call fails; the audio must be retained for a resend.
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "boom" }, { ok: false, status: 500 }));
    const { result } = renderHook(() => useVoiceInput({ enabled: true }));
    const received: string[] = [];
    act(() => { result.current.onTranscript((t) => received.push(t)); });

    act(() => { result.current.startRecording(); });
    await flushMicrotasks();
    await act(async () => { vi.advanceTimersByTime(300); });
    act(() => { result.current.stopRecording(); });
    await flushMicrotasks();

    expect(result.current.state).toBe("error");
    expect(result.current.canRetryTranscription).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    act(() => { result.current.retryTranscription(); });
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(lastCapture?.stop).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBe("idle");
    expect(result.current.canRetryTranscription).toBe(false);
    expect(received).toEqual(["hello"]);
  });

  it("does not offer a transcription retry when capture never started (mic permission)", async () => {
    startCaptureImpl = () => Promise.reject(new MicPermissionError("denied"));
    const { result } = renderHook(() => useVoiceInput({ enabled: true }));

    act(() => { result.current.startRecording(); });
    await flushMicrotasks();

    expect(result.current.state).toBe("error");
    expect(result.current.canRetryTranscription).toBe(false);

    act(() => { result.current.retryTranscription(); });
    await flushMicrotasks();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces a cleanupWarning when cleanupErrorCode is present and cleanup was requested", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ text: "hi", rawText: "hi", cleanupErrorCode: "rate_limited" }),
    );
    const { result } = renderHook(() => useVoiceInput({ enabled: true, cleanup: true }));
    const received: string[] = [];
    act(() => { result.current.onTranscript((t) => received.push(t)); });

    act(() => { result.current.startRecording(); });
    await flushMicrotasks();
    expect(result.current.state).toBe("recording");
    await act(async () => { vi.advanceTimersByTime(300); });
    act(() => { result.current.stopRecording(); });
    await flushMicrotasks();

    expect(result.current.state).toBe("idle");
    expect(result.current.cleanupWarning).toMatch(/cleanup unavailable/i);

    expect(received).toEqual(["hi"]);
  });

  it("clears the cleanupWarning via dismissCleanupWarning (transcript sent to agent)", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ text: "hi", rawText: "hi", cleanupErrorCode: "rate_limited" }),
    );
    const { result } = renderHook(() => useVoiceInput({ enabled: true, cleanup: true }));

    act(() => { result.current.startRecording(); });
    await flushMicrotasks();
    await act(async () => { vi.advanceTimersByTime(300); });
    act(() => { result.current.stopRecording(); });
    await flushMicrotasks();
    expect(result.current.cleanupWarning).toMatch(/cleanup unavailable/i);

    act(() => { result.current.dismissCleanupWarning(); });
    expect(result.current.cleanupWarning).toBeNull();
  });

  it("clears the cleanupWarning when the session switches", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ text: "hi", rawText: "hi", cleanupErrorCode: "rate_limited" }),
    );
    const { result, rerender } = renderHook(
      (props: { sessionId: string }) =>
        useVoiceInput({ enabled: true, cleanup: true, sessionId: props.sessionId }),
      { initialProps: { sessionId: "s1" } },
    );

    act(() => { result.current.startRecording(); });
    await flushMicrotasks();
    await act(async () => { vi.advanceTimersByTime(300); });
    act(() => { result.current.stopRecording(); });
    await flushMicrotasks();
    expect(result.current.cleanupWarning).toMatch(/cleanup unavailable/i);

    act(() => { rerender({ sessionId: "s2" }); });
    expect(result.current.cleanupWarning).toBeNull();
  });

  it("discards the recording when the session switches during getUserMedia", async () => {

    const cap = makeFakeCapture();
    let releaseCapture: () => void = () => {};
    startCaptureImpl = () =>
      new Promise<FakeCapture>((resolve) => { releaseCapture = () => resolve(cap); });

    const { result, rerender } = renderHook(
      (props: { sessionId: string }) => useVoiceInput({ enabled: true, sessionId: props.sessionId }),
      { initialProps: { sessionId: "s1" } },
    );

    act(() => { result.current.startRecording(); });
    await flushMicrotasks();                                              

    act(() => { rerender({ sessionId: "s2" }); });

    await act(async () => { releaseCapture(); });
    await flushMicrotasks();

    expect(cap.abort).toHaveBeenCalledTimes(1);
    expect(result.current.state).not.toBe("recording");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("finalizes the recording on a genuine window blur (tab away)", async () => {
    const { result } = renderHook(() => useVoiceInput({ enabled: true }));
    const received: string[] = [];
    act(() => { result.current.onTranscript((t) => received.push(t)); });

    act(() => { result.current.startRecording(); });
    await flushMicrotasks();
    expect(result.current.state).toBe("recording");

    await act(async () => { vi.advanceTimersByTime(300); });

    await act(async () => { window.dispatchEvent(new Event("blur")); });
    await flushMicrotasks();

    expect(lastCapture?.stop).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBe("idle");
    expect(received).toEqual(["hello"]);
  });

  it("does NOT finalize when a window blur is caused by focus moving into an iframe", async () => {

    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const activeElDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, "activeElement");
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => iframe });

    try {
      const { result } = renderHook(() => useVoiceInput({ enabled: true }));

      act(() => { result.current.startRecording(); });
      await flushMicrotasks();
      expect(result.current.state).toBe("recording");
      await act(async () => { vi.advanceTimersByTime(300); });

      await act(async () => { window.dispatchEvent(new Event("blur")); });
      await flushMicrotasks();

      expect(lastCapture?.stop).not.toHaveBeenCalled();
      expect(result.current.state).toBe("recording");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      if (activeElDescriptor) Object.defineProperty(document, "activeElement", activeElDescriptor);
      iframe.remove();
    }
  });

  describe("push-to-talk release", () => {
    const HOTKEY = "ctrl+shift+space";
    const press = () =>
      act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", ctrlKey: true, shiftKey: true })); });
    const keyup = (init: KeyboardEventInit) =>
      act(() => { window.dispatchEvent(new KeyboardEvent("keyup", init)); });

    it.each([
      ["the main key first", { key: " ", ctrlKey: true, shiftKey: true }],
      ["Shift first", { key: "Shift", ctrlKey: true }],
      ["Ctrl first", { key: "Control", shiftKey: true }],
    ])("stops when the user lets go of %s", async (_name, release) => {
      const { result } = renderHook(() => useVoiceInput({ enabled: true, hotkey: HOTKEY }));
      press();
      await flushMicrotasks();
      expect(result.current.state).toBe("recording");
      await act(async () => { vi.advanceTimersByTime(300); });

      keyup(release);
      await flushMicrotasks();

      expect(lastCapture?.stop).toHaveBeenCalledTimes(1);
      expect(result.current.state).toBe("idle");
    });

    it("does not stop a clicked recording when the user types", async () => {
      const { result } = renderHook(() => useVoiceInput({ enabled: true, hotkey: HOTKEY }));
      act(() => { result.current.startRecording(); });
      await flushMicrotasks();

      keyup({ key: " " });
      keyup({ key: "Shift" });

      expect(result.current.state).toBe("recording");
    });

    it("does not stop a clicked recording for a key whose release it never saw", async () => {
      const { result } = renderHook(() => useVoiceInput({ enabled: true, hotkey: HOTKEY }));
      press();
      await flushMicrotasks();
      act(() => { result.current.cancelRecording(); });
      act(() => { result.current.startRecording(); });
      await flushMicrotasks();

      keyup({ key: " " });

      expect(result.current.state).toBe("recording");
    });

    it("stops a recording that the held key started in a view it opened", async () => {
      const { result } = renderHook(() => useVoiceInput({ enabled: true, hotkey: HOTKEY }));
      act(() => { result.current.startRecording({ hotkeyHeld: true }); });
      await flushMicrotasks();
      await act(async () => { vi.advanceTimersByTime(300); });

      keyup({ key: "Shift", ctrlKey: true });
      await flushMicrotasks();

      expect(lastCapture?.stop).toHaveBeenCalledTimes(1);
    });
  });

  it("stops recording when voice input is turned off", async () => {
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useVoiceInput({ enabled }),
      { initialProps: { enabled: true } },
    );
    act(() => { result.current.startRecording(); });
    await flushMicrotasks();

    rerender({ enabled: false });

    expect(lastCapture?.abort).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBe("idle");
  });

  describe("while the browser has not granted the microphone yet", () => {
    let grants: { capture: FakeCapture; grant: () => void; deny: () => void }[];

    beforeEach(() => {
      grants = [];
      startCaptureImpl = () => new Promise<FakeCapture>((resolve, reject) => {
        const capture = makeFakeCapture();
        grants.push({
          capture,
          grant: () => resolve(capture),
          deny: () => reject(new MicPermissionError("denied")),
        });
      });
    });

    const grant = async (i = 0) => {
      await act(async () => { grants[i].grant(); });
      await flushMicrotasks();
    };

    it("drops the recording when the key is released first", async () => {
      const { result } = renderHook(() => useVoiceInput({ enabled: true, hotkey: "ctrl+shift+space" }));
      act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", ctrlKey: true, shiftKey: true })); });
      act(() => { window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", ctrlKey: true, shiftKey: true })); });
      await grant();
      expect(grants[0].capture.abort).toHaveBeenCalledTimes(1);
      expect(result.current.state).toBe("idle");
    });

    it("drops a held recording when the window loses the focus, but not a clicked one", async () => {
      const held = renderHook(() => useVoiceInput({ enabled: true, hotkey: "ctrl+shift+space" }));
      act(() => { held.result.current.startRecording({ hotkeyHeld: true }); });
      const clicked = renderHook(() => useVoiceInput({ enabled: true }));
      act(() => { clicked.result.current.startRecording(); });
      act(() => { window.dispatchEvent(new Event("blur")); });
      await grant(0);
      await grant(1);
      expect(held.result.current.state).toBe("idle");
      expect(clicked.result.current.state).toBe("recording");
    });

    it("asks for one microphone when it is started twice", async () => {
      const { result, unmount } = renderHook(() => useVoiceInput({ enabled: true }));
      act(() => { result.current.startRecording(); });
      act(() => { result.current.startRecording(); });
      expect(grants).toHaveLength(1);
      await grant();
      expect(result.current.state).toBe("recording");
      unmount();
      expect(grants[0].capture.abort).toHaveBeenCalledTimes(1);
    });

    it("records after a release and a second press", async () => {
      const { result } = renderHook(() => useVoiceInput({ enabled: true }));
      act(() => { result.current.startRecording(); });
      act(() => { result.current.stopRecording(); });
      act(() => { result.current.startRecording(); });
      await grant();
      expect(result.current.state).toBe("recording");
    });

    it("releases the microphone after an unmount", async () => {
      const { result, unmount } = renderHook(() => useVoiceInput({ enabled: true }));
      act(() => { result.current.startRecording(); });
      unmount();
      await grant();
      expect(grants[0].capture.abort).toHaveBeenCalledTimes(1);
    });

    it("releases the microphone after a cancel", async () => {
      const { result } = renderHook(() => useVoiceInput({ enabled: true }));
      act(() => { result.current.startRecording(); });
      act(() => { result.current.cancelRecording(); });
      await grant();
      expect(grants[0].capture.abort).toHaveBeenCalledTimes(1);
      expect(result.current.state).toBe("idle");
    });

    it("releases the microphone when voice input was turned off", async () => {
      const { result, rerender } = renderHook(
        ({ enabled }: { enabled: boolean }) => useVoiceInput({ enabled }),
        { initialProps: { enabled: true } },
      );
      act(() => { result.current.startRecording(); });
      rerender({ enabled: false });
      await grant();
      expect(grants[0].capture.abort).toHaveBeenCalledTimes(1);
    });

    it("still says that the microphone was denied after a release", async () => {
      const { result } = renderHook(() => useVoiceInput({ enabled: true }));
      act(() => { result.current.startRecording(); });
      act(() => { result.current.stopRecording(); });
      await act(async () => { grants[0].deny(); });
      await flushMicrotasks();
      expect(result.current.errorMessage).toBe("denied");
    });

    it("clears an earlier error when the new recording is dropped", async () => {
      const { result } = renderHook(() => useVoiceInput({ enabled: true }));
      act(() => { result.current.startRecording(); });
      await act(async () => { grants[0].deny(); });
      await flushMicrotasks();
      expect(result.current.state).toBe("error");
      act(() => { result.current.startRecording(); });
      act(() => { result.current.stopRecording(); });
      await grant(1);
      expect(result.current.state).toBe("idle");
    });

    it("records on in the session that the new-session draft became", async () => {
      const { result, rerender } = renderHook(
        ({ sessionId }: { sessionId: string }) => useVoiceInput({ enabled: true, sessionId }),
        { initialProps: { sessionId: "new:acme-pending" } },
      );
      act(() => { result.current.startRecording(); });
      promoteDraft("new:acme-pending", "c1");
      rerender({ sessionId: "c1" });
      await grant();
      expect(result.current.state).toBe("recording");
    });
  });

  it("surfaces a MicPermissionError message when capture fails to start", async () => {
    startCaptureImpl = () =>
      Promise.reject(new MicPermissionError("Microphone access denied — enable it"));
    const { result } = renderHook(() => useVoiceInput({ enabled: true }));

    act(() => { result.current.startRecording(); });
    await flushMicrotasks();

    expect(result.current.state).toBe("error");
    expect(result.current.errorMessage).toMatch(/denied/i);
  });
});
