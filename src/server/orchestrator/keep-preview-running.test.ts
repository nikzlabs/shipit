import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  createKeepPreviewRestartSupervisor,
  restoreReservedPreviews,
} from "./keep-preview-running.js";
import type { SessionInfo } from "../shared/types.js";

const session = (overrides: Partial<SessionInfo> = {}): SessionInfo => ({
  id: "s1", title: "Preview", createdAt: "2024-01-01", lastUsedAt: "2024-01-01",
  remoteUrl: "", workspaceDir: "/workspace/s1", keepPreviewRunning: true, ...overrides,
});

function deps(current = session(), runners: Record<string, object> = {}) {
  const emitter = new EventEmitter();
  const containers = new Map<string, { status: string }>();
  const getOrCreate = vi.fn();
  const archiving = { now: false };
  return {
    archiving,
    emitter,
    containers,
    getOrCreate,
    value: {
      sessionManager: { listAll: () => [current], get: () => current, isArchiving: () => archiving.now },
      runnerRegistry: { getOrCreate, get: (id: string) => runners[id] },
      containerManager: Object.assign(emitter, { get: (id: string) => containers.get(id) }),
      defaultAgentId: "claude" as const,
      broadcastLog: vi.fn(),
    } as any,
  };
}

describe("keep-preview-running lifecycle", () => {
  const gaveUp: unknown = expect.stringContaining("could not be restored");

  it("restores a reserved session without a running container at startup", () => {
    const d = deps();
    expect(restoreReservedPreviews(d.value)).toEqual(["s1"]);
    expect(d.getOrCreate).toHaveBeenCalledWith("s1", "/workspace/s1", "claude");
  });

  it("skips an archived session whose reservation flag was never cleared", () => {
    const d = deps(session({ userArchived: true, archived: true }));
    expect(restoreReservedPreviews(d.value)).toEqual([]);
    expect(d.getOrCreate).not.toHaveBeenCalled();
  });

  it("does not restart a preview while its session is being archived", () => {
    vi.useFakeTimers();
    const d = deps();
    const supervisor = createKeepPreviewRestartSupervisor({ ...d.value, delaysMs: [10] });
    supervisor.handleUnexpectedExit("s1");
    d.archiving.now = true;
    vi.advanceTimersByTime(10);
    expect(d.getOrCreate).not.toHaveBeenCalled();
    supervisor.dispose();
    vi.useRealTimers();
  });

  it("does not duplicate a session that already has a runner", () => {
    const d = deps(session(), { s1: {} });
    d.containers.set("s1", { status: "running" });
    expect(restoreReservedPreviews(d.value)).toEqual([]);
    expect(d.getOrCreate).not.toHaveBeenCalled();
  });

  it("restores routing for a reserved session whose container survived the restart", () => {
    const d = deps();
    d.containers.set("s1", { status: "running" });
    expect(restoreReservedPreviews(d.value)).toEqual(["s1"]);
    expect(d.getOrCreate).toHaveBeenCalledWith("s1", "/workspace/s1", "claude");
  });

  it("bounds unexpected-exit recovery and reports exhaustion", () => {
    vi.useFakeTimers();
    const d = deps();
    const supervisor = createKeepPreviewRestartSupervisor({ ...d.value, delaysMs: [10, 20, 30] });
    supervisor.handleUnexpectedExit("s1");
    vi.advanceTimersByTime(30);
    expect(d.getOrCreate).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(119_999);
    expect(d.value.broadcastLog).not.toHaveBeenCalledWith("s1", "server", gaveUp);
    vi.advanceTimersByTime(1);
    expect(d.value.broadcastLog).toHaveBeenCalledWith("s1", "server", gaveUp);
    supervisor.dispose();
    vi.useRealTimers();
  });

  it("does not report exhaustion when the last attempt starts the container", () => {
    vi.useFakeTimers();
    const d = deps();
    const supervisor = createKeepPreviewRestartSupervisor({ ...d.value, delaysMs: [10] });
    supervisor.handleUnexpectedExit("s1");
    vi.advanceTimersByTime(30);
    d.emitter.emit("container_started", "s1");
    vi.advanceTimersByTime(200_000);
    expect(d.getOrCreate).toHaveBeenCalledTimes(1);
    expect(d.value.broadcastLog).not.toHaveBeenCalledWith("s1", "server", gaveUp);
    supervisor.dispose();
    vi.useRealTimers();
  });

  it("cancels remaining retries after a successful container start", () => {
    vi.useFakeTimers();
    const d = deps();
    const supervisor = createKeepPreviewRestartSupervisor({ ...d.value, delaysMs: [10, 20, 30] });
    supervisor.handleUnexpectedExit("s1");
    vi.advanceTimersByTime(10);
    d.emitter.emit("container_started", "s1");
    vi.advanceTimersByTime(100);
    expect(d.getOrCreate).toHaveBeenCalledTimes(1);
    supervisor.dispose();
    vi.useRealTimers();
  });
});
