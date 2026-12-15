import { performance } from "node:perf_hooks";

/**
 * Wall-clock time the orchestrator's own main thread could not service I/O. A worker stream that
 * looks idle while the orchestrator was stalled or saturated says nothing about the worker, so
 * staleness rules measure "down" as listening time, not as wall-clock (the 2026-12-02 incident:
 * a 14 s block plus minutes of saturation made a healthy worker look unreachable for 109 s).
 */

export const HEARTBEAT_MS = 500;
/** A tick this late means the loop was blocked for the whole gap. */
export const STALL_DRIFT_MS = 1_000;
/** Saturation shows as a busy loop with short tasks, which drift alone does not reveal. */
export const SATURATED_UTILIZATION = 0.9;
export const UTILIZATION_WINDOW_TICKS = 4;
/** After a stall the backlog is still draining, and a probe sent then can time out on our side. */
export const RECOVERY_GRACE_MS = 30_000;
const RETAIN_MS = 30 * 60_000;

export class SchedulingHealth {
  private readonly lost: [number, number][] = [];
  private degradedUntil = 0;

  constructor(private readonly now: () => number = () => Date.now()) {}

  recordLost(from: number, to: number): void {
    if (to <= from) return;
    const last = this.lost.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else this.lost.push([from, to]);
    this.degradedUntil = Math.max(this.degradedUntil, to + RECOVERY_GRACE_MS);
    const horizon = to - RETAIN_MS;
    while (this.lost.length > 0 && this.lost[0][1] < horizon) this.lost.shift();
  }

  /** True while stalled or saturated, and for a grace window after. */
  isDegraded(at = this.now()): boolean {
    return at < this.degradedUntil;
  }

  listeningMsSince(since: number, at = this.now()): number {
    let lostMs = 0;
    for (const [a, b] of this.lost) {
      const start = Math.max(a, since);
      const end = Math.min(b, at);
      if (end > start) lostMs += end - start;
    }
    return Math.max(0, at - since - lostMs);
  }
}

/** Process-wide; reports nothing lost until `startSchedulingHeartbeat` runs. */
export const schedulingHealth = new SchedulingHealth();

export function startSchedulingHeartbeat(health: SchedulingHealth = schedulingHealth): () => void {
  let lastMono = performance.now();
  let lastWall = Date.now();
  const window: { elu: ReturnType<typeof performance.eventLoopUtilization>; wall: number }[] = [
    { elu: performance.eventLoopUtilization(), wall: lastWall },
  ];
  const timer = setInterval(() => {
    const nowMono = performance.now();
    const nowWall = Date.now();
    if (nowMono - lastMono - HEARTBEAT_MS > STALL_DRIFT_MS) health.recordLost(lastWall, nowWall);
    const elu = performance.eventLoopUtilization();
    window.push({ elu, wall: nowWall });
    if (window.length > UTILIZATION_WINDOW_TICKS + 1) window.shift();
    if (window.length === UTILIZATION_WINDOW_TICKS + 1) {
      const oldest = window[0];
      if (performance.eventLoopUtilization(elu, oldest.elu).utilization > SATURATED_UTILIZATION) {
        health.recordLost(oldest.wall, nowWall);
      }
    }
    lastMono = nowMono;
    lastWall = nowWall;
  }, HEARTBEAT_MS);
  timer.unref();
  return () => clearInterval(timer);
}
