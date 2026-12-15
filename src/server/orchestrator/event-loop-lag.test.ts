import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  lagWarning, PROFILE_FAILURE_RETRY_MS, pruneCpuProfiles, SaturationProfiler, startEventLoopLagMonitor,
} from "./event-loop-lag.js";

const ms = (n: number) => n * 1e6;
const context = { processCpuPercent: 97.4, load1: 41.23 };

function fakeHistogram(p99Ms: number, maxMs: number, meanMs = 1) {
  return { percentile: () => ms(p99Ms), max: ms(maxMs), mean: ms(meanMs) };
}

describe("lagWarning", () => {
  it("stays silent when p99 and max are under their thresholds", () => {
    expect(lagWarning(fakeHistogram(50, 400), 10_000, context, 200, 1_000)).toBeNull();
  });

  it("warns when p99 is over its threshold, with process CPU and host load", () => {
    expect(lagWarning(fakeHistogram(350, 600, 40), 10_000, context, 200, 1_000))
      .toMatch(/^\[event-loop\] lag over 10s: p99=350ms max=600ms mean=40ms cpu=97% load1=41\.2\/\d+$/);
  });

  it("warns on sustained saturation that shows as low lag but a busy main thread", () => {
    expect(lagWarning(fakeHistogram(40, 300), 10_000, { ...context, utilization: 0.97 }, 200, 1_000))
      .toMatch(/busy=97%$/);
  });

  it("warns when the threadpool is slow while the loop itself is fine", () => {
    expect(lagWarning(fakeHistogram(5, 20), 10_000, { ...context, utilization: 0.2, threadpoolMs: 4_200 }, 200, 1_000))
      .toMatch(/busy=20% threadpool=4200ms$/);
  });

  it("stays silent when the main thread is busy but under the threshold", () => {
    expect(lagWarning(fakeHistogram(5, 20), 10_000, { ...context, utilization: 0.5, threadpoolMs: 3 }, 200, 1_000))
      .toBeNull();
  });

  it("warns on one long stall that p99 does not show", () => {
    expect(lagWarning(fakeHistogram(30, 5_000), 10_000, context, 200, 1_000)).toContain("max=5000ms");
  });
});

describe("startEventLoopLagMonitor", () => {
  it("reports a real stall of the main thread", async () => {
    const lines: string[] = [];
    const stop = startEventLoopLagMonitor({
      windowMs: 600, p99WarnMs: 10_000, maxWarnMs: 150, warn: (line) => lines.push(line),
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const end = Date.now() + 400;
      while (Date.now() < end) { /* block the event loop */ }
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(lines.length).toBeGreaterThan(0);
      expect(lines[0]).toMatch(/^\[event-loop\] lag over 1s: p99=\d+ms max=\d+ms mean=\d+ms cpu=\d+% load1=[\d.]+\/\d+ busy=\d+% threadpool=\d+ms$/);
    } finally {
      stop();
    }
  });
});

describe("SaturationProfiler", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
  });
  async function tmp(): Promise<string> {
    const d = await fs.mkdtemp(path.join(os.tmpdir(), "cpu-prof-"));
    dirs.push(d);
    return d;
  }

  it("profiles only after two saturated windows in a row", async () => {
    const captured: string[] = [];
    const p = new SaturationProfiler({ dir: await tmp(), now: () => 0, capture: async (f) => { captured.push(f); } });
    await p.ready;
    expect(p.observe(true)).toBeNull();
    expect(p.observe(false)).toBeNull();
    expect(p.observe(true)).toBeNull();
    const file = p.observe(true);
    expect(file).toMatch(/orchestrator-.*\.cpuprofile$/);
    await p.idle;
    expect(captured).toEqual([file]);
  });

  it("takes at most one profile per interval", async () => {
    let now = 1_000_000;
    const captured: string[] = [];
    const p = new SaturationProfiler({
      dir: await tmp(), now: () => now, minIntervalMs: 3_600_000,
      capture: async (f) => { captured.push(f); },
    });
    await p.ready;
    p.observe(true);
    expect(p.observe(true)).not.toBeNull();
    await p.idle;
    now += 3_599_999;
    expect(p.observe(true)).toBeNull();
    now += 1;
    expect(p.observe(true)).not.toBeNull();
    await p.idle;
    expect(captured).toHaveLength(2);
  });

  it("keeps the hourly limit across a restart", async () => {
    const dir = await tmp();
    const now = Date.now();
    await fs.writeFile(path.join(dir, "orchestrator-earlier.cpuprofile"), "{}");
    const p = new SaturationProfiler({ dir, now: () => now, capture: async () => undefined });
    await p.ready;
    p.observe(true);
    expect(p.observe(true)).toBeNull();
  });

  it("retries a failed capture after a short backoff, not after an hour", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let now = 10_000_000;
    let fail = true;
    const captured: string[] = [];
    const p = new SaturationProfiler({
      dir: await tmp(), now: () => now,
      capture: async (f) => {
        if (fail) throw new Error("inspector unavailable");
        captured.push(f);
        await fs.writeFile(f, "{}");
      },
    });
    await p.ready;
    p.observe(true);
    expect(p.observe(true)).not.toBeNull();
    await p.idle;
    now += PROFILE_FAILURE_RETRY_MS - 1;
    expect(p.observe(true)).toBeNull();
    now += 1;
    fail = false;
    expect(p.observe(true)).not.toBeNull();
    await p.idle;
    expect(captured).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it("does not capture before the last capture time is read from disk", () => {
    const p = new SaturationProfiler({ dir: path.join(os.tmpdir(), "no-such-dir-cpu-prof"), now: () => 0, capture: async () => undefined });
    p.observe(true);
    expect(p.observe(true)).toBeNull();
  });

  it("does not count a partial write as a capture after a restart", async () => {
    const dir = await tmp();
    await fs.writeFile(path.join(dir, "orchestrator-x.cpuprofile.partial"), "{");
    const p = new SaturationProfiler({ dir, now: () => Date.now(), capture: async () => undefined });
    await p.ready;
    p.observe(true);
    expect(p.observe(true)).not.toBeNull();
    await p.idle;
  });

  it("does not start a second capture while one is running", async () => {
    let release: (() => void) | undefined;
    const p = new SaturationProfiler({
      dir: await tmp(), now: () => 0, minIntervalMs: 0,
      capture: () => new Promise<void>((r) => { release = r; }),
    });
    await p.ready;
    p.observe(true);
    expect(p.observe(true)).not.toBeNull();
    expect(p.observe(true)).toBeNull();
    await vi.waitFor(() => { expect(release).toBeDefined(); });
    release?.();
    await p.idle;
  });

  it("keeps only the newest profiles", async () => {
    const dir = await tmp();
    let now = Date.parse("2026-12-02T20:00:00Z");
    const p = new SaturationProfiler({
      dir, now: () => now, minIntervalMs: 0, keep: 5,
      capture: (f) => fs.writeFile(f, "{}"),
    });
    const written: string[] = [];
    for (let i = 0; i < 7; i++) {
      p.observe(true);
      const f = p.observe(true);
      if (f) written.push(path.basename(f));
      await p.idle;
      p.observe(false);
      now += 60_000;
    }
    await fs.writeFile(path.join(dir, "unrelated.txt"), "x");
    await pruneCpuProfiles(dir, 5);
    const left = (await fs.readdir(dir)).filter((n) => n.endsWith(".cpuprofile")).sort();
    expect(left).toEqual(written.slice(-5));
    expect(await fs.readdir(dir)).toContain("unrelated.txt");
  });

  it("writes a real CPU profile through the inspector", async () => {
    const dir = await tmp();
    const p = new SaturationProfiler({ dir, now: () => 0, durationMs: 100 });
    await p.ready;
    p.observe(true);
    const file = p.observe(true);
    await p.idle;
    const profile = JSON.parse(await fs.readFile(file!, "utf8")) as { nodes: unknown[] };
    expect(profile.nodes.length).toBeGreaterThan(0);
  });
});
