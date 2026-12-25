/** The real `useVoiceInput` runs here; only the microphone and the transcribe request are faked. */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import { useSettingsStore } from "../stores/settings-store.js";
import { getSavedDraftMessage, saveDraftMessage } from "../utils/local-storage.js";
import { newSessionDraftKey, promoteDraft } from "../voice/draft-transcripts.js";

vi.mock("../voice/capture.js", () => ({
  startCapture: () =>
    Promise.resolve({
      stop: () => Promise.resolve({ blob: new Blob(["a"]), mimeType: "audio/webm" }),
      abort: vi.fn(),
    }),
  MicPermissionError: class extends Error {},
}));

const { MessageInput } = await import("./MessageInput/MessageInput.js");

let answers: ((res: Response) => void)[] = [];
const ok = (text: string, extra = {}) => new Response(JSON.stringify({ text, rawText: text, ...extra }));
const refused = () => new Response(JSON.stringify({ error: "boom" }), { status: 500 });

const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r)); });

async function answer(res: Response) {
  await act(async () => { answers.shift()!(res); });
  await flush();
}

function composer(props: { focusKey: string; sessionId?: string; hasActiveSession?: boolean; onSend?: () => boolean }) {
  return <MessageInput onSend={() => true} disabled={false} hasActiveSession {...props} />;
}

const textarea = () => screen.getByPlaceholderText<HTMLTextAreaElement>(/Describe what to build/);
const micState = () => screen.getByTestId("mic-button").getAttribute("data-state");

async function recordAndStop() {
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
  fireEvent.click(screen.getByTestId("mic-button"));
  await flush();
  now.mockReturnValue(5_000);
  fireEvent.click(screen.getByTestId("mic-button"));
  await flush();
  now.mockRestore();
  expect(micState()).toBe("transcribing");
}

beforeEach(() => {
  localStorage.clear();
  answers = [];
  useSettingsStore.setState({ voiceInputEnabled: true, cleanupEnabled: true });
  vi.stubGlobal("fetch", vi.fn((url: string) =>
    url === "/api/voice/transcribe"
      ? new Promise<Response>((resolve) => { answers.push(resolve); })
      : Promise.resolve(new Response("{}"))));
  vi.spyOn(console, "error").mockImplementation(() => {});
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a transcript that arrives after a session switch (docs/144-voice-input)", () => {
  it("goes to the draft of the session it was recorded in", async () => {
    saveDraftMessage("s1", "typed in one");
    saveDraftMessage("s2", "typed in two");
    const { rerender } = render(composer({ focusKey: "s1", sessionId: "s1" }));
    await recordAndStop();

    rerender(composer({ focusKey: "s2", sessionId: "s2" }));
    await answer(ok("spoken", { cleanupErrorCode: "rate_limited" }));

    expect(textarea().value).toBe("typed in two");
    expect(getSavedDraftMessage("s2")).toBe("typed in two");
    expect(screen.queryByText(/cleanup unavailable/i)).toBeNull();

    rerender(composer({ focusKey: "s1", sessionId: "s1" }));
    expect(textarea().value).toBe("typed in one spoken");
  });

  it("is inserted as usual when the user is back before it arrives", async () => {
    const { rerender } = render(composer({ focusKey: "s1", sessionId: "s1" }));
    await recordAndStop();
    rerender(composer({ focusKey: "s2", sessionId: "s2" }));
    rerender(composer({ focusKey: "s1", sessionId: "s1" }));
    await answer(ok("spoken"));
    expect(textarea().value).toBe("spoken");
  });

  it("can be resent after a failure, and still goes to its own session", async () => {
    const { rerender } = render(composer({ focusKey: "s1", sessionId: "s1" }));
    await recordAndStop();
    rerender(composer({ focusKey: "s2", sessionId: "s2" }));
    // The switch focuses the textarea a frame later, and focus leaving the error panel dismisses it.
    await act(async () => { await new Promise((r) => requestAnimationFrame(r)); });
    await answer(refused());

    expect(await screen.findByText(/in the session where you recorded it/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resend" }));
    await flush();
    await answer(ok("spoken"));

    expect(textarea().value).toBe("");
    expect(getSavedDraftMessage("s1")).toBe("spoken");
  });

  describe("recorded in a new-session draft", () => {
    const newView = (sessionId?: string, startsSession = true) => composer({
      focusKey: "new:acme",
      sessionId,
      hasActiveSession: false,
      // What `runSend` does when it leaves the new-session route.
      onSend: () => {
        if (startsSession && sessionId) promoteDraft(newSessionDraftKey("acme"), sessionId);
        return true;
      },
    });
    const session = (id: string) => composer({ focusKey: id, sessionId: id });
    const typeAndSend = () => {
      fireEvent.change(textarea(), { target: { value: "first message" } });
      fireEvent.click(screen.getByLabelText("Send message"));
    };

    it("follows the sent draft into its session, also when the session was claimed after the recording", async () => {
      const { rerender } = render(newView());
      await recordAndStop();
      rerender(newView("c1"));
      typeAndSend();
      rerender(session("c1"));
      await answer(ok("spoken"));
      expect(textarea().value).toBe("spoken");
      expect(getSavedDraftMessage("new:acme")).toBeUndefined();
    });

    it("waits in the session's draft when it arrives before the navigation", async () => {
      const { rerender } = render(newView("c1"));
      await recordAndStop();
      typeAndSend();
      await answer(ok("spoken"));
      expect(textarea().value).toBe("");
      rerender(session("c1"));
      expect(textarea().value).toBe("spoken");
    });

    it("does not reach the next new-session draft of the same repository", async () => {
      const { rerender } = render(newView("c1"));
      await recordAndStop();
      typeAndSend();
      rerender(session("c1"));
      rerender(newView("c2"));
      await answer(ok("spoken"));
      expect(textarea().value).toBe("");
      expect(getSavedDraftMessage("c1")).toBe("spoken");

      await recordAndStop();
      await answer(ok("another"));
      expect(textarea().value).toBe("another");
    });

    it("stays in the composer after a command that starts no session", async () => {
      render(newView("c1", false));
      await recordAndStop();
      typeAndSend();
      await answer(ok("spoken"));
      expect(textarea().value).toBe("spoken");
    });

    it("stays in the draft when the user opens another session instead", async () => {
      const { rerender } = render(newView("c1"));
      await recordAndStop();
      // The session store changes before the route does.
      rerender(newView("s2"));
      rerender(session("s2"));
      await answer(ok("spoken"));
      expect(textarea().value).toBe("");
      expect(getSavedDraftMessage("new:acme")).toBe("spoken");
    });
  });

  it("belongs to the draft it was started in when a new-session draft is sent during the recording", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { rerender } = render(composer({ focusKey: "new:acme", sessionId: "c1", hasActiveSession: false }));
    fireEvent.click(screen.getByTestId("mic-button"));
    await flush();
    promoteDraft(newSessionDraftKey("acme"), "c1");
    now = 5_000;
    fireEvent.click(screen.getByTestId("mic-button"));
    await flush();
    rerender(composer({ focusKey: "c1", sessionId: "c1" }));
    await answer(ok("spoken"));
    expect(textarea().value).toBe("spoken");
    expect(getSavedDraftMessage("new:acme")).toBeUndefined();
  });

  it("is saved when the composer is gone", async () => {
    const { unmount } = render(composer({ focusKey: "s1", sessionId: "s1" }));
    await recordAndStop();
    unmount();
    await answer(ok("spoken"));
    expect(getSavedDraftMessage("s1")).toBe("spoken");
  });

  it("reaches a composer that was mounted again for the same session", async () => {
    saveDraftMessage("s1", "typed");
    const { unmount } = render(composer({ focusKey: "s1", sessionId: "s1" }));
    await recordAndStop();
    unmount();
    const { rerender } = render(composer({ focusKey: "s1", sessionId: "s1" }));
    textarea().setSelectionRange(5, 5);
    await answer(ok("spoken"));
    expect(textarea().value).toBe("typed spoken");
    rerender(composer({ focusKey: "s2", sessionId: "s2" }));
    expect(getSavedDraftMessage("s1")).toBe("typed spoken");
  });
});
