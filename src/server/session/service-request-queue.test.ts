
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ServiceRequestQueue } from "./service-request-queue.js";

const TIMEOUT = { timeoutMs: 1_000, timeoutMessage: (action: string) => `${action} timed out` };

describe("ServiceRequestQueue", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("resolves a pending request via its requestId", async () => {
    const queue = new ServiceRequestQueue();
    const { requestId, promise } = queue.enqueue<{ ok: boolean }>("start", TIMEOUT);

    expect(queue.resolve(requestId, { ok: true })).toBe(true);
    await expect(promise).resolves.toEqual({ ok: true });
  });

  it("returns false for an unknown requestId", () => {
    const queue = new ServiceRequestQueue();
    expect(queue.resolve("nope", {})).toBe(false);
    expect(queue.reject("nope", new Error("x"))).toBe(false);
  });

  it("times out at the deadline of the request, not before", async () => {
    const queue = new ServiceRequestQueue();
    const { promise } = queue.enqueue("start", { ...TIMEOUT, timeoutMs: 10_000 });
    let settled = false;
    void promise.catch(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(settled).toBe(false);

    const assertion = expect(promise).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(5_001);
    await assertion;
  });

  it("uses a caller-supplied timeout message", async () => {
    const queue = new ServiceRequestQueue();
    const { promise } = queue.enqueue("start", {
      timeoutMs: 500,
      timeoutMessage: (action, ms) => `custom: ${action} ${ms}`,
    });
    const assertion = expect(promise).rejects.toThrow("custom: start 500");

    await vi.advanceTimersByTimeAsync(501);
    await assertion;
  });

  it("a resolved request never fires its timeout", async () => {
    const queue = new ServiceRequestQueue();
    const { requestId, promise } = queue.enqueue("stop", TIMEOUT);
    queue.resolve(requestId, { ok: true });

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(promise).resolves.toEqual({ ok: true });
  });

  it("cancelAll drains every pending entry", async () => {
    const queue = new ServiceRequestQueue();
    const a = queue.enqueue("start", TIMEOUT);
    const b = queue.enqueue("list", TIMEOUT);

    const assertions = Promise.all([
      expect(a.promise).rejects.toThrow("shutting down"),
      expect(b.promise).rejects.toThrow("shutting down"),
    ]);
    queue.cancelAll("shutting down");
    await assertions;

    expect(queue.resolve(a.requestId, {})).toBe(false);
  });
});
