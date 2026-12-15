import { describe, it, expect } from "vitest";
import Docker from "dockerode";
import { memoryUsageWithoutCache, readDockerMemoryStats } from "./docker-memory.js";

function fakeDocker(containers: {
  Id: string;
  Labels: Record<string, string>;
  usage: number;
  stats?: Record<string, number>;
  failStats?: boolean;
}[]): Docker {
  return {
    info: async () => ({ MemTotal: 1000 }),
    listContainers: async () => containers.map(({ Id, Labels }) => ({ Id, Labels })),
    getContainer: (id: string) => ({
      stats: async () => {
        const c = containers.find((x) => x.Id === id);
        if (c?.failStats) throw new Error("stats unavailable");
        return { memory_stats: { usage: c?.usage ?? 0, stats: c?.stats } };
      },
    }),
  } as unknown as Docker;
}

describe("readDockerMemoryStats", () => {
  it("attributes agent and service containers to their session", async () => {
    const stats = await readDockerMemoryStats(fakeDocker([
      { Id: "agent-a", Labels: { "shipit-session-id": "a" }, usage: 100 },
      { Id: "web-a", Labels: { "shipit-parent-session": "a" }, usage: 30 },
      { Id: "db-a", Labels: { "shipit-parent-session": "a" }, usage: 20 },
      { Id: "agent-b", Labels: { "shipit-session-id": "b" }, usage: 50 },
    ]));

    expect(stats?.usedBytes).toBe(200);
    expect(stats?.totalBytes).toBe(1000);
    expect(stats?.bySession).toEqual({
      a: { agentBytes: 100, serviceBytes: 50 },
      b: { agentBytes: 50, serviceBytes: 0 },
    });
  });

  it("attributes a session that has services but no agent container", async () => {
    const stats = await readDockerMemoryStats(fakeDocker([
      { Id: "web-a", Labels: { "shipit-parent-session": "a" }, usage: 40 },
    ]));

    expect(stats?.bySession).toEqual({ a: { agentBytes: 0, serviceBytes: 40 } });
  });

  it("counts unlabelled containers in the total but attributes them to nobody", async () => {
    const stats = await readDockerMemoryStats(fakeDocker([
      { Id: "orchestrator", Labels: {}, usage: 70 },
      { Id: "agent-a", Labels: { "shipit-session-id": "a" }, usage: 30 },
    ]));

    expect(stats?.usedBytes).toBe(100);
    expect(stats?.bySession).toEqual({ a: { agentBytes: 30, serviceBytes: 0 } });
  });

  it("omits a session whose container stats could not be read", async () => {
    const stats = await readDockerMemoryStats(fakeDocker([
      { Id: "agent-a", Labels: { "shipit-session-id": "a" }, usage: 100 },
      { Id: "web-a", Labels: { "shipit-parent-session": "a" }, usage: 0, failStats: true },
      { Id: "agent-b", Labels: { "shipit-session-id": "b" }, usage: 50 },
    ]));

    expect(stats?.bySession).toEqual({ b: { agentBytes: 50, serviceBytes: 0 } });
    expect(stats?.usedBytes).toBe(150);
  });

  it("excludes reclaimable file cache from the total and the per-session attribution", async () => {
    const stats = await readDockerMemoryStats(fakeDocker([
      { Id: "agent-a", Labels: { "shipit-session-id": "a" }, usage: 300, stats: { inactive_file: 250 } },
      { Id: "web-a", Labels: { "shipit-parent-session": "a" }, usage: 80, stats: { inactive_file: 60 } },
      { Id: "orchestrator", Labels: {}, usage: 400, stats: { inactive_file: 370 } },
    ]));

    expect(stats?.usedBytes).toBe(100);
    expect(stats?.bySession).toEqual({ a: { agentBytes: 50, serviceBytes: 20 } });
  });

  it("returns null when Docker is unreachable", async () => {
    const broken = { info: async () => { throw new Error("no docker"); } } as unknown as Docker;
    expect(await readDockerMemoryStats(broken)).toBeNull();
  });
});

describe("memoryUsageWithoutCache", () => {
  it("subtracts inactive_file on cgroup v2", () => {
    expect(memoryUsageWithoutCache({ usage: 1000, stats: { inactive_file: 700, active_file: 100 } })).toBe(300);
  });

  it("prefers total_inactive_file on cgroup v1", () => {
    expect(memoryUsageWithoutCache({ usage: 1000, stats: { total_inactive_file: 600, inactive_file: 50 } })).toBe(400);
  });

  it("falls back to inactive_file when total_inactive_file is not below usage", () => {
    expect(memoryUsageWithoutCache({ usage: 1000, stats: { total_inactive_file: 1200, inactive_file: 300 } })).toBe(700);
  });

  it("keeps raw usage when no cache figure is reported", () => {
    expect(memoryUsageWithoutCache({ usage: 1000 })).toBe(1000);
    expect(memoryUsageWithoutCache(undefined)).toBe(0);
  });

  it("keeps raw usage when the cache figure is not below usage", () => {
    expect(memoryUsageWithoutCache({ usage: 500, stats: { inactive_file: 500 } })).toBe(500);
  });
});
