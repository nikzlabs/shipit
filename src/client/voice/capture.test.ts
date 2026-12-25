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
});
