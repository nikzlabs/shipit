import { afterEach, describe, expect, it, vi } from "vitest";
import { startCapture } from "./capture.js";

afterEach(() => { vi.unstubAllGlobals(); });

describe("startCapture", () => {
  it("releases the microphone when the recorder cannot start", async () => {
    const stop = vi.fn();
    vi.stubGlobal("navigator", {
      mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop }] }) },
    });
    vi.stubGlobal("MediaRecorder", class {
      static isTypeSupported = () => false;
      start() { throw new Error("no codec"); }
    });

    await expect(startCapture()).rejects.toThrow("no codec");
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("returns the audio when the recorder ended before Stop was pressed", async () => {
    const recorders: FakeRecorder[] = [];
    class FakeRecorder extends EventTarget {
      static isTypeSupported = () => false;
      state = "inactive";
      mimeType = "audio/webm";
      constructor() { super(); recorders.push(this); }
      start() { this.state = "recording"; }
      stop() { /* an inactive recorder fires no event */ }
    }
    vi.stubGlobal("navigator", {
      mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [] }) },
    });
    vi.stubGlobal("MediaRecorder", FakeRecorder);

    const capture = await startCapture();
    // The microphone was unplugged: the browser ends the recording by itself.
    const [recorder] = recorders;
    recorder.state = "inactive";
    recorder.dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob(["audio"]) }));
    recorder.dispatchEvent(new Event("stop"));

    const result = await capture.stop();
    expect(result.blob.size).toBe(5);
  }, 1000);
});
