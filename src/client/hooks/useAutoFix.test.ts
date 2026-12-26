import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useAutoFix } from "./useAutoFix.js";
import type { PreviewError } from "./usePreviewErrors.js";
import { usePreviewStore } from "../stores/preview-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { resumeSessionInternal } from "../stores/actions/session-actions.js";

// One object per error, as the store keeps them.
const made = new Map<string, PreviewError>();
const errors = (...messages: string[]): PreviewError[] => messages.map((message, i) => {
  const id = `${i}-${message}`;
  const error = made.get(id) ?? { id, type: "error", message, timestamp: "2026-01-01T00:00:00Z" };
  made.set(id, error);
  return error;
});

let fetchMock: ReturnType<typeof vi.fn>;
const dispatches = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/agent/dispatch")).length;

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, queued: false }) }));
  vi.stubGlobal("fetch", fetchMock);
  useSessionStore.setState({ sessionId: "s1" });
  usePreviewStore.setState({ autoFixEnabled: true, autoFixRetries: 0 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  usePreviewStore.getState().reset();
});

const setup = () => renderHook(
  (props: { previewErrors: PreviewError[]; isLoading: boolean }) => useAutoFix({ ...props, status: "open" }),
  { initialProps: { previewErrors: errors(), isLoading: false } },
);
const wait = (ms: number) => { act(() => { vi.advanceTimersByTime(ms); }); };

describe("useAutoFix", () => {
  it("sends a later error after the first fix started a turn within the cooldown", () => {
    const { rerender } = setup();
    rerender({ previewErrors: errors("a"), isLoading: false });
    expect(dispatches()).toBe(1);

    wait(1000);
    rerender({ previewErrors: errors("a"), isLoading: true });
    wait(60_000);
    rerender({ previewErrors: errors("a"), isLoading: false });
    rerender({ previewErrors: errors("a", "b"), isLoading: false });
    expect(dispatches()).toBe(2);
  });

  it("skips an error during the cooldown, and sends the next one after it", () => {
    const { rerender } = setup();
    rerender({ previewErrors: errors("a"), isLoading: false });
    wait(4000);
    rerender({ previewErrors: errors("a", "b"), isLoading: false });
    expect(dispatches()).toBe(1);

    wait(1000);
    rerender({ previewErrors: errors("a", "b", "c"), isLoading: false });
    expect(dispatches()).toBe(2);
  });

  it("still sends new errors when the full list no longer grows", () => {
    const { rerender } = setup();
    const [a, b, c, d] = errors("a", "b", "c", "d");
    rerender({ previewErrors: [a, b, c], isLoading: false });
    wait(5000);
    rerender({ previewErrors: [b, c, d], isLoading: false });
    expect(dispatches()).toBe(2);
  });

  it("does not send the errors a session already had when the user switches to it", () => {
    act(() => {
      usePreviewStore.setState({ errors: errors("old") });
      usePreviewStore.getState().snapshotSession("s2");
      usePreviewStore.setState({ errors: [] });
    });
    renderHook(() => useAutoFix({ previewErrors: usePreviewStore((s) => s.errors), isLoading: false, status: "open" }));
    act(() => { usePreviewStore.getState().addError(errors("a")[0]); });
    expect(dispatches()).toBe(1);
    wait(5000);

    act(() => { resumeSessionInternal("s2"); });
    expect(usePreviewStore.getState().errors).toEqual(errors("old"));
    expect(dispatches()).toBe(1);

    act(() => { usePreviewStore.getState().addError(errors("new")[0]); });
    expect(dispatches()).toBe(2);
  });

  it("turns itself off after three rounds of an error that keeps coming back", () => {
    const { rerender } = setup();
    for (let n = 1; n <= 5; n++) {
      rerender({ previewErrors: errors(...Array<string>(n).fill("same")), isLoading: false });
      wait(5000);
    }
    expect(dispatches()).toBe(3);
    expect(usePreviewStore.getState().autoFixEnabled).toBe(false);
  });

  it("starts the three rounds again when the switch is turned off and on", () => {
    const { rerender } = setup();
    const round = () => {
      rerender({ previewErrors: errors(), isLoading: false });
      rerender({ previewErrors: errors("same"), isLoading: false });
      wait(5000);
    };
    round();
    round();
    expect(usePreviewStore.getState().autoFixRetries).toBe(2);

    act(() => { usePreviewStore.getState().toggleAutoFix(); });
    act(() => { usePreviewStore.getState().toggleAutoFix(); });
    round();
    expect(usePreviewStore.getState().autoFixRetries).toBe(1);
    round();
    round();
    expect(dispatches()).toBe(5);
    round();
    expect(dispatches()).toBe(5);
    expect(usePreviewStore.getState().autoFixEnabled).toBe(false);
  });
});
