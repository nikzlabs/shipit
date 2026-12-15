import { describe, expect, it } from "vitest";
import { RECOVERY_GRACE_MS, SchedulingHealth, startSchedulingHeartbeat } from "./scheduling-health.js";

describe("SchedulingHealth", () => {
  it("counts all wall-clock time as listening when nothing was lost", () => {
    const health = new SchedulingHealth(() => 10_000);
    expect(health.listeningMsSince(4_000)).toBe(6_000);
    expect(health.isDegraded()).toBe(false);
  });

  it("subtracts only the lost time that overlaps the asked-for span", () => {
    const health = new SchedulingHealth(() => 100_000);
    health.recordLost(10_000, 20_000);
    health.recordLost(50_000, 80_000);
    expect(health.listeningMsSince(0)).toBe(100_000 - 10_000 - 30_000);
    expect(health.listeningMsSince(60_000)).toBe(40_000 - 20_000);
  });

  it("merges overlapping lost spans instead of counting them twice", () => {
    const health = new SchedulingHealth(() => 30_000);
    health.recordLost(10_000, 14_000);
    health.recordLost(12_000, 16_000);
    expect(health.listeningMsSince(0)).toBe(30_000 - 6_000);
  });

  it("stays degraded for the recovery grace after a stall ends", () => {
    let now = 20_000;
    const health = new SchedulingHealth(() => now);
    health.recordLost(5_000, 20_000);
    expect(health.isDegraded()).toBe(true);
    now = 20_000 + RECOVERY_GRACE_MS - 1;
    expect(health.isDegraded()).toBe(true);
    now = 20_000 + RECOVERY_GRACE_MS;
    expect(health.isDegraded()).toBe(false);
  });
});

describe("startSchedulingHeartbeat", () => {
  it("records a real block of the main thread as lost time", async () => {
    const health = new SchedulingHealth();
    const stop = startSchedulingHeartbeat(health);
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const start = Date.now();
      while (Date.now() - start < 1_800) { /* block the event loop */ }
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(health.isDegraded()).toBe(true);
      expect(health.listeningMsSince(start)).toBeLessThan(Date.now() - start - 1_000);
    } finally {
      stop();
    }
  });
});
