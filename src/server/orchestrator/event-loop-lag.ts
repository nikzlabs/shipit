import os from "node:os";
import path from "node:path";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { Session } from "node:inspector/promises";
import { monitorEventLoopDelay, performance, type ELDHistogram } from "node:perf_hooks";

export const EVENT_LOOP_WINDOW_MS = 10_000;
export const EVENT_LOOP_P99_WARN_MS = 200;
// One long stall is a single sample, which p99 over a window of many samples hides.
export const EVENT_LOOP_MAX_WARN_MS = 1_000;
// Saturation by many short tasks keeps lag low while throughput collapses; only busy time shows it.
export const EVENT_LOOP_UTILIZATION_WARN = 0.9;
// fs, dns.lookup, zlib and crypto share libuv's small threadpool; a stall there leaves the loop idle.
export const THREADPOOL_WARN_MS = 1_000;
const THREADPOOL_PROBE_MS = 1_000;

// The 2026-12-02 saturation could not be reproduced outside production; a profile taken
// while it happens is the only evidence of the hot path.
export const PROFILE_DURATION_MS = 10_000;
export const PROFILE_MIN_INTERVAL_MS = 60 * 60_000;
export const PROFILE_KEEP = 5;
export const PROFILE_FAILURE_RETRY_MS = 5 * 60_000;
// 5x the default 1 ms keeps the profile, and the pause to serialize it, small.
const PROFILE_SAMPLING_INTERVAL_US = 5_000;
const SATURATED_WINDOWS_TO_PROFILE = 2;
const PROFILE_SUFFIX = ".cpuprofile";

export type CaptureCpuProfile = (file: string, durationMs: number) => Promise<void>;

export async function captureCpuProfile(file: string, durationMs: number): Promise<void> {
  const session = new Session();
  session.connect();
  try {
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: PROFILE_SAMPLING_INTERVAL_US });
    await session.post("Profiler.start");
    await new Promise<void>((resolve) => { setTimeout(resolve, durationMs).unref(); });
    const { profile } = await session.post("Profiler.stop");
    // Renamed into place only when whole: a startup scan reads any `.cpuprofile` as a capture.
    const partial = `${file}.partial`;
    try {
      await writeFile(partial, JSON.stringify(profile));
      await rename(partial, file);
    } catch (err) {
      await rm(partial, { force: true });
      throw err;
    }
  } finally {
    session.disconnect();
  }
}

/** Deletes all but the newest `keep` profiles; names sort by capture time. */
export async function pruneCpuProfiles(dir: string, keep = PROFILE_KEEP): Promise<void> {
  const names = (await readdir(dir).catch(() => [] as string[]))
    .filter((n) => n.endsWith(PROFILE_SUFFIX))
    .sort();
  for (const name of names.slice(0, Math.max(0, names.length - keep))) {
    await rm(path.join(dir, name), { force: true });
  }
}

export interface SaturationProfilerOptions {
  dir: string;
  now?: () => number;
  capture?: CaptureCpuProfile;
  durationMs?: number;
  minIntervalMs?: number;
  keep?: number;
}

/** Starts one CPU profile after consecutive saturated windows, at most once per interval. */
export class SaturationProfiler {
  private streak = 0;
  private lastStartedAt = -Infinity;
  private inFlight = false;

  constructor(private readonly opts: SaturationProfilerOptions) {
    // The hourly limit must hold across restarts during a saturation that outlives the process.
    this.ready = this.seedFromDisk().finally(() => { this.seeded = true; });
  }

  private seeded = false;

  /** Settles once the last capture time has been read back from disk. */
  readonly ready: Promise<void>;

  private async seedFromDisk(): Promise<void> {
    const names = await readdir(this.opts.dir).catch(() => [] as string[]);
    for (const name of names.filter((n) => n.endsWith(PROFILE_SUFFIX))) {
      const s = await stat(path.join(this.opts.dir, name)).catch(() => null);
      if (s) this.lastStartedAt = Math.max(this.lastStartedAt, s.mtimeMs - (this.opts.durationMs ?? PROFILE_DURATION_MS));
    }
  }

  /** Returns the profile's path when this window started a capture. */
  observe(saturated: boolean): string | null {
    this.streak = saturated ? this.streak + 1 : 0;
    if (this.streak < SATURATED_WINDOWS_TO_PROFILE || this.inFlight || !this.seeded) return null;
    const now = (this.opts.now ?? Date.now)();
    if (now - this.lastStartedAt < (this.opts.minIntervalMs ?? PROFILE_MIN_INTERVAL_MS)) return null;
    this.lastStartedAt = now;
    this.inFlight = true;
    const file = path.join(this.opts.dir, `orchestrator-${new Date(now).toISOString().replace(/[:.]/g, "-")}${PROFILE_SUFFIX}`);
    void this.run(file);
    return file;
  }

  /** Settles when the capture started by `observe` has been written and pruned. */
  idle: Promise<void> = Promise.resolve();

  private run(file: string): Promise<void> {
    this.idle = (async () => {
      try {
        await mkdir(this.opts.dir, { recursive: true });
        await (this.opts.capture ?? captureCpuProfile)(file, this.opts.durationMs ?? PROFILE_DURATION_MS);
        const size = (await stat(file).catch(() => null))?.size ?? 0;
        console.warn(`[event-loop] CPU profile saved: ${file} (${Math.round(size / 1024)} KB)`);
      } catch (err) {
        // A failed attempt must not cost the hour: the saturation it was meant to catch may still be on.
        this.lastStartedAt = (this.opts.now ?? Date.now)()
          - (this.opts.minIntervalMs ?? PROFILE_MIN_INTERVAL_MS) + PROFILE_FAILURE_RETRY_MS;
        console.warn(`[event-loop] CPU profile ${file} failed:`, err instanceof Error ? err.message : err);
        return;
      } finally {
        this.inFlight = false;
      }
      try {
        await pruneCpuProfiles(this.opts.dir, this.opts.keep ?? PROFILE_KEEP);
      } catch (err) {
        console.warn("[event-loop] pruning old CPU profiles failed:", err instanceof Error ? err.message : err);
      } finally {
        this.inFlight = false;
      }
    })();
    return this.idle;
  }
}

export interface EventLoopLagOptions {
  windowMs?: number;
  p99WarnMs?: number;
  maxWarnMs?: number;
  utilizationWarn?: number;
  threadpoolWarnMs?: number;
  warn?: (line: string) => void;
  /** Where saturation-triggered CPU profiles go; none are taken without it. */
  profileDir?: string;
}

type LagHistogram = Pick<ELDHistogram, "percentile" | "max" | "mean">;

/**
 * Lag alone cannot tell a blocked main thread from a CPU-starved host: high
 * `cpu` (this process) points at our own JavaScript, low `cpu` with high `load1` at the host.
 * `utilization` is the main thread's busy share; `threadpoolMs` the slowest threadpool round trip.
 */
export interface LagContext {
  processCpuPercent: number;
  load1: number;
  utilization?: number;
  threadpoolMs?: number;
}

const NS_PER_MS = 1e6;

export function lagWarning(
  histogram: LagHistogram,
  windowMs: number,
  context: LagContext,
  p99WarnMs = EVENT_LOOP_P99_WARN_MS,
  maxWarnMs = EVENT_LOOP_MAX_WARN_MS,
  utilizationWarn = EVENT_LOOP_UTILIZATION_WARN,
  threadpoolWarnMs = THREADPOOL_WARN_MS,
): string | null {
  const p99 = histogram.percentile(99) / NS_PER_MS;
  const max = histogram.max / NS_PER_MS;
  const { utilization, threadpoolMs } = context;
  if (
    p99 <= p99WarnMs && max <= maxWarnMs
    && (utilization === undefined || utilization <= utilizationWarn)
    && (threadpoolMs === undefined || threadpoolMs <= threadpoolWarnMs)
  ) return null;
  const mean = histogram.mean / NS_PER_MS;
  const busy = utilization !== undefined ? ` busy=${Math.round(utilization * 100)}%` : "";
  const pool = threadpoolMs !== undefined ? ` threadpool=${Math.round(threadpoolMs)}ms` : "";
  return `[event-loop] lag over ${Math.round(windowMs / 1000)}s: p99=${Math.round(p99)}ms max=${Math.round(max)}ms mean=${Math.round(mean)}ms`
    + ` cpu=${Math.round(context.processCpuPercent)}% load1=${context.load1.toFixed(1)}/${os.availableParallelism()}${busy}${pool}`;
}

export function startEventLoopLagMonitor(opts: EventLoopLagOptions = {}): () => void {
  const windowMs = opts.windowMs ?? EVENT_LOOP_WINDOW_MS;
  const warn = opts.warn ?? ((line: string) => console.warn(line));
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  let cpuStart = process.cpuUsage();
  let wallStart = performance.now();
  let eluStart = performance.eventLoopUtilization();
  const profiler = opts.profileDir ? new SaturationProfiler({ dir: opts.profileDir }) : null;

  let probeStartedAt: number | null = null;
  let threadpoolMaxMs = 0;
  const probeThreadpool = (): void => {
    if (probeStartedAt !== null) return;
    const started = performance.now();
    probeStartedAt = started;
    const done = (): void => {
      threadpoolMaxMs = Math.max(threadpoolMaxMs, performance.now() - started);
      probeStartedAt = null;
    };
    void stat("/").catch(() => undefined).finally(done);
  };
  probeThreadpool();
  const probeTimer = setInterval(probeThreadpool, Math.min(THREADPOOL_PROBE_MS, windowMs));
  probeTimer.unref();

  const timer = setInterval(() => {
    const cpu = process.cpuUsage(cpuStart);
    const wallMs = performance.now() - wallStart;
    const processCpuPercent = wallMs > 0 ? ((cpu.user + cpu.system) / 1000 / wallMs) * 100 : 0;
    const elu = performance.eventLoopUtilization();
    const utilization = performance.eventLoopUtilization(elu, eluStart).utilization;
    const pendingMs = probeStartedAt !== null ? performance.now() - probeStartedAt : 0;
    const threadpoolMs = Math.max(threadpoolMaxMs, pendingMs);
    const line = lagWarning(
      histogram, windowMs,
      { processCpuPercent, load1: os.loadavg()[0], utilization, threadpoolMs },
      opts.p99WarnMs, opts.maxWarnMs, opts.utilizationWarn, opts.threadpoolWarnMs,
    );
    const saturated = utilization > (opts.utilizationWarn ?? EVENT_LOOP_UTILIZATION_WARN)
      || histogram.max / NS_PER_MS > (opts.maxWarnMs ?? EVENT_LOOP_MAX_WARN_MS);
    const profile = profiler?.observe(saturated);
    if (line) warn(profile ? `${line} profile=${profile}` : line);
    histogram.reset();
    cpuStart = process.cpuUsage();
    wallStart = performance.now();
    eluStart = elu;
    threadpoolMaxMs = 0;
  }, windowMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    clearInterval(probeTimer);
    histogram.disable();
  };
}
