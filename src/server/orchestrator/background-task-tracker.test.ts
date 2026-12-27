import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { BackgroundTaskTracker, BACKGROUND_TASK_TTL_MS } from "./background-task-tracker.js";

describe("BackgroundTaskTracker", () => {
  const task = (id: string, description?: string) => ({ id, type: "local_bash", description });

  // `set` stamps its own `Date.now()`, so on a real clock one tick before a test
  // reads it back fails an assertion on the boundary millisecond.
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("reports the count while a streaming process is resident", () => {
    const t = new BackgroundTaskTracker();
    t.set([task("a"), task("b")]);
    expect(t.count(true)).toBe(2);
  });

  it("replaces the list wholesale rather than merging", () => {
    const t = new BackgroundTaskTracker();
    t.set([task("a"), task("b")]);
    t.set([task("c")]);
    expect(t.count(true)).toBe(1);
    expect(t.descriptions(true)).toEqual(["c"]);
  });

  it("treats an empty list as drained", () => {
    const t = new BackgroundTaskTracker();
    t.set([task("a")]);
    t.set([]);
    expect(t.count(true)).toBe(0);
  });

  it("reports zero when no streaming process is resident", () => {
    const t = new BackgroundTaskTracker();
    t.set([task("a")]);
    expect(t.count(false)).toBe(0);
    expect(t.descriptions(false)).toEqual([]);
  });

  it("decays a stale count so a dropped drain event can't strand a session", () => {
    const t = new BackgroundTaskTracker();
    t.set([task("a")]);
    const now = Date.now();
    expect(t.count(true, now + BACKGROUND_TASK_TTL_MS - 1)).toBe(1);
    expect(t.count(true, now + BACKGROUND_TASK_TTL_MS)).toBe(0);
    expect(t.descriptions(true, now + BACKGROUND_TASK_TTL_MS)).toEqual([]);
  });

  it("still trusts the count through a long silent background task", () => {
    const t = new BackgroundTaskTracker();
    t.set([task("a", "sleep 1800")]);
    const now = Date.now();
    expect(t.count(true, now + 30 * 60_000)).toBe(1);
    expect(t.descriptions(true, now + 30 * 60_000)).toEqual(["sleep 1800"]);
  });

  it("expires exactly one hour after the list last changed", () => {
    const t = new BackgroundTaskTracker();
    t.set([task("a", "sleep 3600")]);
    const start = Date.now();
    expect(t.count(true, start + 60 * 60_000 - 1)).toBe(1);
    expect(t.count(true, start + 60 * 60_000)).toBe(0);
  });

  it("restarts the window when any later list update arrives", () => {
    const t = new BackgroundTaskTracker();
    t.set([task("a", "long")]);
    vi.advanceTimersByTime(59 * 60_000);
    t.set([task("a", "long"), task("b", "short")]);
    t.set([task("a", "long")]);
    const renewed = Date.now();
    expect(t.count(true, renewed + 59 * 60_000)).toBe(1);
    expect(t.count(true, renewed + 60 * 60_000)).toBe(0);
  });

  it("clears everything on demand", () => {
    const t = new BackgroundTaskTracker();
    t.set([task("a")]);
    t.clear();
    expect(t.count(true)).toBe(0);
  });

  it("says whether a clear dropped a list, so the owner announces only a real change", () => {
    const t = new BackgroundTaskTracker();
    expect(t.clear()).toBe(false);
    t.set([task("a")]);
    expect(t.clear()).toBe(true);
    expect(t.clear()).toBe(false);
  });

  // planning#710 — the decay changed no state, so an open chat kept "Waiting for:" after it.
  describe("expiry callback", () => {
    it("runs once when an unchanged list reaches the TTL, with the list still held", () => {
      let held: number[] = [];
      const t: BackgroundTaskTracker = new BackgroundTaskTracker(() => { held.push(t.count(true)); });
      t.set([task("a")]);
      vi.advanceTimersByTime(BACKGROUND_TASK_TTL_MS - 1);
      expect(held).toEqual([]);
      vi.advanceTimersByTime(1);
      // The count has decayed; the list is still there for the owner's clear to report.
      expect(held).toEqual([0]);
      expect(t.clear()).toBe(true);
      held = [];
      vi.advanceTimersByTime(BACKGROUND_TASK_TTL_MS);
      expect(held).toEqual([]);
    });

    it("keeps one timer, restarted by each list update", () => {
      const onExpire = vi.fn();
      const t = new BackgroundTaskTracker(onExpire);
      t.set([task("a")]);
      vi.advanceTimersByTime(59 * 60_000);
      t.set([task("a"), task("b")]);
      t.set([task("a")]);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(59 * 60_000);
      expect(onExpire).not.toHaveBeenCalled();
      vi.advanceTimersByTime(60_000);
      expect(onExpire).toHaveBeenCalledTimes(1);
    });

    it("arms nothing while the list is empty", () => {
      const onExpire = vi.fn();
      const t = new BackgroundTaskTracker(onExpire);
      t.set([]);
      expect(vi.getTimerCount()).toBe(0);
      t.set([task("a")]);
      t.set([]);
      expect(vi.getTimerCount()).toBe(0);
      t.set([task("a")]);
      t.clear();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(BACKGROUND_TASK_TTL_MS);
      expect(onExpire).not.toHaveBeenCalled();
    });
  });

  it("falls back to the task id when the backend gave no description", () => {
    const t = new BackgroundTaskTracker();
    t.set([task("abc123", undefined)]);
    expect(t.descriptions(true)).toEqual(["abc123"]);
  });
});
