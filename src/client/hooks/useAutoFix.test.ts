import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useAutoFix } from "./useAutoFix.js";
import type { PreviewError } from "./usePreviewErrors.js";
import { usePreviewStore } from "../stores/preview-store.js";
import { useSessionStore } from "../stores/session-store.js";

const errors = (...messages: string[]): PreviewError[] =>
  messages.map((message, i) => ({ id: i, type: "error", message, timestamp: "2026-01-01T00:00:00Z" }) as unknown as PreviewError);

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
  usePreviewStore.setState({ autoFixEnabled: false, autoFixRetries: 0 });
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
