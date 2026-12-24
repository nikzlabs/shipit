import { describe, it, expect, vi } from "vitest";
import { stopRetainedStack, type RetainedStackDeps } from "./retained-stack.js";
import type { ServiceManager } from "./service-manager.js";

const S = "session-1";

function setup() {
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
        listContainers: async () => [],
        getNetwork: (name: string) => ({ remove: async () => { events.push(`network ${name} removed`); } }),
      } as never,
      reapOrphans: async () => { events.push("containers reaped"); },
    },
    onPreviewsStopped: () => { events.push("previews announced"); },
  };
  return { deps, events, stop };
}

describe("stopRetainedStack", () => {
  it("stops the manager with its volumes, then removes what is left", async () => {
    const { deps, events, stop } = setup();

    await stopRetainedStack(deps, S);

    expect(stop).toHaveBeenCalledWith(expect.objectContaining({ removeVolumes: true }));
    expect(deps.serviceManagers.has(S)).toBe(false);
    expect(events).toEqual(["manager stopped", "previews announced", "containers reaped"]);
    await vi.waitFor(() => { expect(events.at(-1)).toBe(`network shipit-session-${S} removed`); });
  });

  it("waits for a stop the idle enforcer already started", async () => {
    const { deps, events } = setup();
    deps.serviceManagers.clear();
    deps.composeStopPromises.set(S, new Promise((resolve) => {
      setTimeout(() => { events.push("earlier stop ended"); resolve(); }, 5);
    }));

    await stopRetainedStack(deps, S);

    expect(events).toEqual(["earlier stop ended", "containers reaped"]);
  });

  it("reaps the session's containers when the manager cannot stop them", async () => {
    const { deps, events, stop } = setup();
    stop.mockRejectedValue(new Error("daemon unreachable"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await stopRetainedStack(deps, S);

    expect(events).toEqual(["containers reaped"]);
    logged.mockRestore();
  });
});
