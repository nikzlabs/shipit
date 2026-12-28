import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, waitFor, act, cleanup } from "@testing-library/react";

vi.mock("../utils/session-data.js", () => ({
  loadBootstrapData: vi.fn().mockResolvedValue(undefined),
  loadSessionHistory: vi.fn().mockResolvedValue(undefined),
}));

import { useConnectionSync } from "./useConnectionSync.js";
import { loadSessionHistory } from "../utils/session-data.js";
import { collectPresentChanges, recordPresentChange } from "../stores/present-changes.js";
import { useSessionStore } from "../stores/session-store.js";

afterEach(() => {
  cleanup();
});

/**
 * docs/144 fix #2 — the delivery half of the silent-message-drop fix.
 *
 * App.handleSend stashes a message as `pendingWsMessage` when the WS isn't open
 * yet (e.g. a session just claimed on /{slug}/new). useConnectionSync must flush
 * that pending message the moment the WS opens — otherwise the user's first
 * message is silently dropped.
 */
describe("useConnectionSync — pending message flush (docs/144 fix #2)", () => {
  let hiddenValue = false;

  beforeEach(() => {
    hiddenValue = false;
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hiddenValue,
    });

    useSessionStore.setState({
      sessionId: undefined,
      pendingWsMessage: undefined,
      sessions: [],
      messages: [],
      isLoading: false,
      activity: undefined,
      subAgentSpawns: {},
    });
  });

  function mountOpen() {
    return renderHook(
      ({ status }) => useConnectionSync({ status, send: vi.fn() }),
      { initialProps: { status: "open" } },
    );
  }

  it("flushes pendingWsMessage with the sessionId when the WS opens", async () => {
    useSessionStore.setState({
      sessionId: "s1",
      pendingWsMessage: { type: "send_message", text: "first message" },
    });

    const send = vi.fn(() => true);
    renderHook(() => useConnectionSync({ status: "open", send }));

    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith({
      type: "send_message",
      text: "first message",
      sessionId: "s1",
    });
    // Pending must be cleared so it isn't re-sent on a later reconnect.
    expect(useSessionStore.getState().pendingWsMessage).toBeUndefined();
  });

  it("keeps the message stashed when the flush send is dropped", async () => {

    useSessionStore.setState({
      sessionId: "s1",
      pendingWsMessage: { type: "send_message", text: "first message" },
    });

    const send = vi.fn(() => false);
    renderHook(() => useConnectionSync({ status: "open", send }));

    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(useSessionStore.getState().pendingWsMessage).toEqual({
      type: "send_message",
      text: "first message",
    });
  });

  it("does not send anything while the WS is still connecting", () => {
    useSessionStore.setState({
      sessionId: "s1",
      pendingWsMessage: { type: "send_message", text: "queued" },
    });

    const send = vi.fn(() => true);
    renderHook(() => useConnectionSync({ status: "connecting", send }));

    expect(send).not.toHaveBeenCalled();

    expect(useSessionStore.getState().pendingWsMessage).toEqual({
      type: "send_message",
      text: "queued",
    });
  });

  it("is a no-op on open when there is no pending message", async () => {
    useSessionStore.setState({ sessionId: "s1", pendingWsMessage: undefined });

    const send = vi.fn(() => true);
    renderHook(() => useConnectionSync({ status: "open", send }));

    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
  });

  it("does not inject a connection-lost agent error while the page is hidden", () => {
    useSessionStore.setState({
      sessionId: "s1",
      isLoading: true,
      messages: [{ role: "user", text: "keep going" }],
    });

    hiddenValue = true;
    const { rerender } = mountOpen();

    rerender({ status: "closed" });

    expect(useSessionStore.getState().isLoading).toBe(true);
    expect(useSessionStore.getState().messages).toEqual([{ role: "user", text: "keep going" }]);
  });

  it("does not inject a connection-lost agent error immediately after mobile foregrounding", () => {
    useSessionStore.setState({
      sessionId: "s1",
      isLoading: true,
      messages: [{ role: "user", text: "keep going" }],
    });

    const { rerender } = mountOpen();

    hiddenValue = false;
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    rerender({ status: "closed" });

    expect(useSessionStore.getState().isLoading).toBe(true);
    expect(useSessionStore.getState().messages).toEqual([{ role: "user", text: "keep going" }]);
  });

  it("still injects a connection-lost agent error after an iframe focus steal", () => {
    useSessionStore.setState({
      sessionId: "s1",
      isLoading: true,
      messages: [{ role: "user", text: "keep going" }],
    });

    const { rerender } = mountOpen();

    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
    });
    hasFocus.mockRestore();

    rerender({ status: "closed" });

    expect(useSessionStore.getState().isLoading).toBe(false);
    expect(useSessionStore.getState().messages.at(-1)).toMatchObject({
      role: "assistant",
      isError: true,
    });
  });

  it("clears the transient compacting indicator on disconnect (docs/178)", () => {
    useSessionStore.setState({ sessionId: "s1", compacting: true });

    const { rerender } = mountOpen();

    rerender({ status: "closed" });

    expect(useSessionStore.getState().compacting).toBe(false);
  });

  it("forgets the present changes of a history load on disconnect, because a later one may be missed", () => {
    const { rerender } = mountOpen();
    const collected = collectPresentChanges("s1");
    const gone = { presentId: "gone", mimeType: "text/html", filePath: "gone.html", createdAt: "2026-12-01T00:00:00.000Z" };
    recordPresentChange("s1", () => [gone]);
    expect(collected.applyTo([])).toEqual([gone]);

    rerender({ status: "closed" });
    recordPresentChange("s1", () => [gone]);
    expect(collected.applyTo([])).toEqual([]);
    collected.stop();
  });

  it("clears a stale sub-agent spinner on disconnect (docs/144)", () => {
    useSessionStore.setState({
      sessionId: "s1",
      subAgentSpawns: { stale: { spawnId: "stale", subAgentId: "codex" } },
    });

    const { rerender } = mountOpen();

    rerender({ status: "closed" });

    expect(useSessionStore.getState().subAgentSpawns).toEqual({});
  });

  it("still injects a connection-lost agent error for a visible non-foreground disconnect", () => {
    useSessionStore.setState({
      sessionId: "s1",
      isLoading: true,
      messages: [{ role: "user", text: "keep going" }],
    });

    const { rerender } = mountOpen();

    rerender({ status: "closed" });

    expect(useSessionStore.getState().isLoading).toBe(false);
    expect(useSessionStore.getState().messages.at(-1)).toMatchObject({
      role: "assistant",
      isError: true,
      text: "Error: Connection lost while the agent was responding. Your message may be incomplete.",
    });
  });
});

describe("useConnectionSync — a failed history load", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is tried again, so the events waiting for it are not held for good", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const load = vi.mocked(loadSessionHistory);
    load.mockReset();
    load.mockRejectedValueOnce(new Error("502")).mockImplementation(() => {
      useSessionStore.setState({ historyLoaded: true });
      return Promise.resolve();
    });
    useSessionStore.setState({ sessionId: "s1", sessions: [], historyLoaded: false });

    renderHook(() => useConnectionSync({ status: "open", send: vi.fn(() => true) }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(load).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(load).toHaveBeenCalledTimes(2);
    expect(useSessionStore.getState().historyLoaded).toBe(true);
  });
});
