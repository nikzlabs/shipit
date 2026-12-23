import { describe, expect, it, vi } from "vitest";
import type Docker from "dockerode";
import { cleanupSessionDockerResources } from "./container-lifecycle.js";

describe("cleanupSessionDockerResources", () => {
  it("removes a container that ended by itself after the listing", async () => {
    const container = {
      stop: vi.fn(async () => { throw Object.assign(new Error("container already stopped"), { statusCode: 304 }); }),
      remove: vi.fn(async () => undefined),
    };
    const docker = {
      listContainers: async () => [{ Id: "one-shot", State: "running" }],
      getContainer: () => container,
      listNetworks: async () => [],
      listVolumes: async () => ({ Volumes: [] }),
    } as unknown as Docker;

    await cleanupSessionDockerResources(docker, "session-1");

    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });
});
