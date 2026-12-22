import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Docker from "dockerode";

import { ORCHESTRATOR_IMAGE_ENV, reserveOrchestratorImage, shipitImages } from "./reserved-images.js";

function dockerWhoseContainerRuns(image: string): Pick<Docker, "getContainer"> {
  return { getContainer: () => ({ inspect: async () => ({ Config: { Image: image } }) }) } as unknown as Docker;
}

describe("reserveOrchestratorImage", () => {
  beforeEach(() => { vi.stubEnv(ORCHESTRATOR_IMAGE_ENV, undefined); });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("reserves the name the orchestrator's own container was started from", async () => {
    await reserveOrchestratorImage(dockerWhoseContainerRuns("shipit-shipit"), async () => "self");
    expect(shipitImages()).toContain("shipit-shipit");
  });

  it("reserves nothing for a container started by image id, which no tag can move", async () => {
    await reserveOrchestratorImage(dockerWhoseContainerRuns("sha256:abc"), async () => "self");
    expect(process.env[ORCHESTRATOR_IMAGE_ENV]).toBeUndefined();
  });

  it("says so, and does not stop the startup, when it cannot read its own container", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await reserveOrchestratorImage(dockerWhoseContainerRuns("shipit-shipit"), async () => { throw new Error("no file"); });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("own image name"), "no file");
  });
});
