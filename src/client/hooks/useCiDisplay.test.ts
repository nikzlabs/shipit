import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { deriveCheckRunDisplay, deriveCiDisplay, listCiFailures, useCiDisplay } from "./useCiDisplay.js";

const T0 = 1_800_000_000_000;

describe("deriveCiDisplay", () => {
  it("reports unknown when the poller hasn't spoken", () => {

    expect(deriveCiDisplay(undefined, T0)).toEqual({ kind: "unknown" });
  });

  it("passes through success, failure, and genuine pending", () => {
    expect(
      deriveCiDisplay({ state: "success", total: 3, passed: 3, failed: 0, pending: 0 }, T0),
    ).toEqual({ kind: "success", total: 3 });
    expect(
      deriveCiDisplay({ state: "failure", total: 3, passed: 1, failed: 2, pending: 0 }, T0),
    ).toEqual({ kind: "failure", passed: 1, failed: 2, total: 3 });
    expect(
      deriveCiDisplay({ state: "pending", total: 3, passed: 1, failed: 0, pending: 2 }, T0),
    ).toEqual({ kind: "pending", passed: 1, total: 3 });
  });

  it("reports a server-settled empty check set as terminal", () => {
    expect(
      deriveCiDisplay({ state: "none", total: 0, passed: 0, failed: 0, pending: 0 }, T0),
    ).toEqual({ kind: "none" });
  });

  it("keeps the grace-forced pending inside its window", () => {
    const checks = {
      state: "pending" as const,
      total: 0,
      passed: 0,
      failed: 0,
      pending: 0,
      graceUntil: T0 + 20_000,
    };
    expect(deriveCiDisplay(checks, T0)).toEqual({ kind: "pending", passed: 0, total: 0 });
    expect(deriveCiDisplay(checks, T0 + 19_999)).toEqual({ kind: "pending", passed: 0, total: 0 });
  });

  it("retires the grace-forced pending once its deadline passes", () => {
    const checks = {
      state: "pending" as const,
      total: 0,
      passed: 0,
      failed: 0,
      pending: 0,
      graceUntil: T0 + 20_000,
    };
    expect(deriveCiDisplay(checks, T0 + 20_000)).toEqual({ kind: "none" });
    expect(deriveCiDisplay(checks, T0 + 600_000)).toEqual({ kind: "none" });
  });

  it("never expires a pending state that has real checks behind it", () => {

    const checks = {
      state: "pending" as const,
      total: 2,
      passed: 1,
      failed: 0,
      pending: 1,
      graceUntil: T0 - 1,
    };
    expect(deriveCiDisplay(checks, T0)).toEqual({ kind: "pending", passed: 1, total: 2 });
  });

  it("leaves a pending state with no deadline alone (pre-graceUntil summaries)", () => {
    const checks = { state: "pending" as const, total: 0, passed: 0, failed: 0, pending: 0 };
    expect(deriveCiDisplay(checks, T0 + 600_000)).toEqual({ kind: "pending", passed: 0, total: 0 });
  });
});

describe("workflows that did not start", () => {
  const startupFailures = [{ name: "Labeler", summary: "workflow did not start" }];
  const green = { state: "success" as const, total: 4, passed: 4, failed: 0, pending: 0, startupFailures };
  const none = { state: "none" as const, total: 0, passed: 0, failed: 0, pending: 0, startupFailures };

  it("show as a failure whatever the checks say, also with no checks", () => {
    expect(deriveCiDisplay(green, T0)).toEqual({ kind: "failure", passed: 4, failed: 1, total: 5 });
    expect(deriveCiDisplay(none, T0)).toEqual({ kind: "failure", passed: 0, failed: 1, total: 1 });
    expect(deriveCiDisplay({ ...none, state: "pending", graceUntil: T0 + 20_000 }, T0)).toMatchObject({ kind: "failure" });
  });

  it("do not change what the merge controls read", () => {
    expect(deriveCheckRunDisplay(green, T0)).toEqual({ kind: "success", total: 4 });
    expect(deriveCheckRunDisplay(none, T0)).toEqual({ kind: "none" });
  });

  it("come before the failed checks in the list", () => {
    const failedChecks = [{ name: "lint", summary: "2 errors" }];
    expect(listCiFailures({ ...green, failedChecks }).map((f) => f.name)).toEqual(["Labeler", "lint"]);
  });
});

describe("useCiDisplay", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("flips to the terminal state on its own when the deadline elapses", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const checks = {
      state: "pending" as const,
      total: 0,
      passed: 0,
      failed: 0,
      pending: 0,
      graceUntil: T0 + 20_000,
    };

    const { result } = renderHook(() => useCiDisplay(checks));
    expect(result.current.kind).toBe("pending");

    act(() => {
      vi.advanceTimersByTime(21_000);
    });
    expect(result.current.kind).toBe("none");
  });

  it("schedules no timer when there is nothing to expire", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    renderHook(() =>
      useCiDisplay({ state: "success", total: 1, passed: 1, failed: 0, pending: 0 }),
    );
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    setTimeoutSpy.mockRestore();
  });
});
