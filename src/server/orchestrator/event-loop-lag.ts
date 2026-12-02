import os from "node:os";
import { stat } from "node:fs/promises";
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

export interface EventLoopLagOptions {
  windowMs?: number;
  p99WarnMs?: number;
  maxWarnMs?: number;
  utilizationWarn?: number;
  threadpoolWarnMs?: number;
  warn?: (line: string) => void;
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
    if (line) warn(line);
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
