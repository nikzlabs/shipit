import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useCopiedFlag } from "./useCopiedFlag.js";

describe("useCopiedFlag", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  const mark = (result: { current: ReturnType<typeof useCopiedFlag> }) => act(() => { result.current[1](); });
  const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

  it("starts the time again on a second copy", () => {
    const { result } = renderHook(() => useCopiedFlag(1000));
    mark(result);
    pass(800);
    mark(result);
    pass(800);
    expect(result.current[0]).toBe(true);
    pass(200);
    expect(result.current[0]).toBe(false);
  });

  it("leaves no timer behind on unmount, which would update a page that is gone", () => {
    const { result, unmount } = renderHook(() => useCopiedFlag(1000));
    mark(result);
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts no timer for a copy that ends after the unmount", () => {
    const { result, unmount } = renderHook(() => useCopiedFlag(1000));
    unmount();
    mark(result);
    expect(vi.getTimerCount()).toBe(0);
  });
});
