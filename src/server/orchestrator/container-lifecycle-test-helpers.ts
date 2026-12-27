import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Docker from "dockerode";
import { onTestFinished } from "vitest";
import type { LifecycleDeps } from "./container-lifecycle.js";
import type { ContainerConfig } from "./session-container.js";
import { TEST_CREDENTIALS_DIR } from "./credentials-test-helpers.js";

const notFound = async (): Promise<never> => { throw Object.assign(new Error("none"), { statusCode: 404 }); };

/** A daemon that holds nothing: `over` must supply `createContainer`. */
export function fakeLifecycleDocker(over: Record<string, unknown>, removedContainers: string[] = []): Docker {
  return {
    createVolume: async () => {},
    getVolume: () => ({ inspect: notFound, remove: async () => {} }),
    listContainers: async () => [],
    listNetworks: async () => [],
    listVolumes: async () => ({ Volumes: [] }),
    getNetwork: () => ({ remove: async () => {} }),
    getContainer: (id: string) => ({
      inspect: notFound,
      stop: async () => {},
      remove: async () => { removedContainers.push(id); },
    }),
    ...over,
  } as unknown as Docker;
}

export function fakeCreatedContainer(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    start: async () => {},
    inspect: async () => ({
      Config: { Labels: {} },
      NetworkSettings: { Networks: { "shipit-net": { IPAddress: "172.20.0.9" } } },
    }),
    ...over,
  };
}

export function lifecycleDeps(docker: Docker, over: Partial<LifecycleDeps> = {}): LifecycleDeps {
  return {
    docker,
    containers: new Map(),
    standbySessionIds: new Set<string>(),
    destroyEpochs: new Map<string, number>(),
    emitter: new EventEmitter(),
    baseLabels: () => ({ "shipit-managed": "true" }),
    networkName: "shipit-net",
    workerPort: 9100,
    imageName: "shipit-worker:test",
    skipHealthCheck: true,
    ...over,
  } as unknown as LifecycleDeps;
}

/** A temp dir that holds `session/workspace`, removed when the running test ends. */
export function sessionTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-lifecycle-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "session", "workspace"), { recursive: true });
  return dir;
}

export function sessionConfig(sessionId: string, over: Partial<ContainerConfig> = {}): ContainerConfig {
  const sessionDir = path.join(sessionTmpDir(), "session");
  return {
    sessionId,
    sessionDir,
    workspaceDir: path.join(sessionDir, "workspace"),
    sessionStateDir: path.join(sessionDir, "state"),
    credentialsDir: TEST_CREDENTIALS_DIR,
    imageName: "shipit-worker:test",
    memoryLimit: 512 * 1024 * 1024,
    cpuQuota: 50_000,
    pidsLimit: 256,
    ...over,
  };
}
