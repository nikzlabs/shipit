import { describe, it, expect, vi } from "vitest";
import { stopRetainedStack, type RetainedStackDeps } from "./retained-stack.js";
import type { ServiceManager } from "./service-manager.js";

const S = "session-1";

function setup(listContainers: () => Promise<{ Id: string }[]> = async () => []) {
  const events: string[] = [];
  const stop = vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    events.push("manager stopped");
  });
  const deps: RetainedStackDeps = {
    serviceManagers: new Map([[S, { stop } as unknown as ServiceManager]]),
    composeStopPromises: new Map(),
    containerManager: {
      dockerClient: {
        listContainers: async () => { events.push("project listed"); return listContainers(); },
        listNetworks: async () => [],
      } as never,
      reapOrphans: async () => { events.push("orphans reaped"); },
    },
    onPreviewsStopped: () => { events.push("previews announced"); },
  };
  return { deps, events, stop };
}

describe("stopRetainedStack", () => {
  it("stops the manager with its volumes, then sweeps what is left", async () => {
    const { deps, events, stop } = setup();

    await stopRetainedStack(deps, S);

    expect(stop).toHaveBeenCalledWith(expect.objectContaining({ removeVolumes: true }));
    expect(deps.serviceManagers.has(S)).toBe(false);
    expect(events).toEqual(["manager stopped", "previews announced", "project listed", "orphans reaped"]);
  });

  it("waits for a stop the idle enforcer already started", async () => {
    const { deps, events } = setup();
    deps.serviceManagers.clear();
    deps.composeStopPromises.set(S, new Promise((resolve) => {
      setTimeout(() => { events.push("earlier stop ended"); resolve(); }, 5);
    }));

    await stopRetainedStack(deps, S);

    expect(events).toEqual(["earlier stop ended", "project listed", "orphans reaped"]);
  });

  it("reaps the session's containers when the Compose teardown fails", async () => {
    const { deps, events } = setup(() => Promise.reject(new Error("daemon unreachable")));

    await expect(stopRetainedStack(deps, S)).rejects.toThrow("daemon unreachable");

    expect(events.at(-1)).toBe("orphans reaped");
  });
});
