import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseManager } from "../shared/database.js";
import { RepoStore } from "./repo-store.js";
import { EventEmitter } from "node:events";
import {
  adoptExistingServiceManager,
  applyOverlayDepDirsForSession,
  applyShipitConfigChange,
  buildConfinedCompose,
  buildServiceManager,
  dockerSocketGrantFor,
  emitPluginReposUpdated,
  joinSessionNetworkEndpoints,
  projectComposeAccessFor,
  setupServiceManager,
} from "./service-manager-setup.js";
import { ContainerSessionRunner } from "./container-session-runner.js";
import { installContentKeyDiagnostic } from "./install-content-key.js";
import { isOpsSafeLine } from "./services/host-session-logs.js";
import type { DepDirPublishOutcome } from "./overlay-publish.js";
import { ServiceManager } from "./service-manager.js";
import { serializeStackOp } from "./stack-op-queue.js";
import type { SessionRunnerInterface } from "./session-runner.js";
import type { SessionInfo } from "../shared/types.js";
import type { SessionManager } from "./sessions.js";
import type { SessionContainerManager } from "./session-container.js";
import { resolveShipitConfig } from "../shared/shipit-config.js";
import { expectInvalidShipitConfig } from "../shared/shipit-config-test-guard.js";
import type * as ComposeHelperModule from "./compose-helper.js";
import { FakeImageStore, testSessionImages } from "./image-test-helpers.js";

// Reads come from the test's own workspace; any other confined run fails as it would without Docker.
vi.mock("./compose-helper.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ComposeHelperModule>();
  const { readFile } = await import("node:fs/promises");
  const { resolve } = await import("node:path");
  class ConfinedCompose {
    constructor(private readonly opts: { workspaceDir: string }) {}
    readProjectFile(file: string): Promise<Buffer> {
      return readFile(resolve(this.opts.workspaceDir, file));
    }
    readWorkspaceFile(file: string): Promise<Buffer> {
      return readFile(resolve(this.opts.workspaceDir, file));
    }
    config(): Promise<never> {
      return Promise.reject(new Error("no Compose helper in this test"));
    }
    build(): Promise<never> {
      return Promise.reject(new Error("no Compose helper in this test"));
    }
    up(): Promise<never> {
      return Promise.reject(new Error("no Compose helper in this test"));
    }
  }
  return { ...actual, ConfinedCompose };
});

const REMOTE = "https://github.com/owner/repo.git";

let dbManager: DatabaseManager;
let repoStore: RepoStore;
let tmpDir: string;

beforeEach(() => {
  dbManager = new DatabaseManager(":memory:");
  repoStore = new RepoStore(dbManager);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trust-gate-test-"));
});

afterEach(() => {
  dbManager.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeRunner(): SessionRunnerInterface & { emitMessage: ReturnType<typeof vi.fn> } {
  return {
    sessionId: "s1",
    sessionDir: tmpDir,
    emitMessage: vi.fn(),
    on: vi.fn(),
    setServiceManager: vi.fn(),
  } as unknown as SessionRunnerInterface & { emitMessage: ReturnType<typeof vi.fn> };
}

function containerRunner(workerUrl: string, sessionDir = tmpDir): ContainerSessionRunner {
  return new ContainerSessionRunner({ sessionId: "s1", sessionDir, defaultAgentId: "claude", workerUrl });
}

function makeDeps(remoteUrl: string | undefined, workspaceDir = tmpDir) {
  const sessionManager = {
    get: () => ({ workspaceDir, remoteUrl }),
  } as unknown as SessionManager;
  return {
    sessionManager,
    repoStore,
    serviceManagers: new Map<string, ServiceManager>(),
    composeStopPromises: new Map<string, Promise<void>>(),
    composeWarnings: new Map<string, string>(),
    composeNotConfigured: new Set<string>(),
    containerManager: null,
    serviceEnvDir: path.join(tmpDir, "..", "service-env"),
  };
}

function makeFakeManager() {
  return {
    composeFile: "docker-compose.yml",
    dockerSocket: false,
    reconcile: vi.fn(async () => { /* no compose stack in tests */ }),
    stop: vi.fn(async () => { /* no compose stack in tests */ }),
    getServices: () => [],
    startError: null as string | null,
    updateComposeConfig: vi.fn(function (this: { composeFile: string; dockerSocket: boolean }, next: { file: string; dockerSocket: boolean }) {
      const changed = next.file !== this.composeFile || next.dockerSocket !== this.dockerSocket;
      this.composeFile = next.file;
      this.dockerSocket = next.dockerSocket;
      return changed;
    }),
  };
}

describe("setupServiceManager trust gate (docs/178)", () => {
  it("defers setup for an untrusted remote — nothing is emitted", () => {
    repoStore.add(REMOTE);
    const runner = makeRunner();
    const deps = makeDeps(REMOTE);

    setupServiceManager(runner, deps);

    expect(runner.emitMessage).not.toHaveBeenCalled();
    expect(deps.composeNotConfigured.has("s1")).toBe(false);
  });

  it("proceeds once the remote is trusted", () => {
    repoStore.add(REMOTE);
    repoStore.setTrusted(REMOTE, true);
    const runner = makeRunner();
    const deps = makeDeps(REMOTE);

    setupServiceManager(runner, deps);

    expect(runner.emitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "compose_not_configured", sessionId: "s1" }),
    );
    expect(deps.composeNotConfigured.has("s1")).toBe(true);
  });

  it("sends the hosted previews once trusted, and again after an edit (docs/356-hosted-previews)", () => {
    repoStore.add(REMOTE);
    const file = path.join(tmpDir, "shipit.yaml");
    fs.writeFileSync(file, "hosted-previews:\n  a:\n    url: https://a.example\n");
    const runner = makeRunner();
    const deps = makeDeps(REMOTE);
    setupServiceManager(runner, deps);
    expect(runner.emitMessage).not.toHaveBeenCalled();

    repoStore.setTrusted(REMOTE, true);
    setupServiceManager(runner, deps);
    expect(runner.emitMessage).toHaveBeenCalledWith({
      type: "hosted_previews", sessionId: "s1", previews: [{ name: "a", url: "https://a.example/" }],
    });

    fs.writeFileSync(file, "hosted-previews:\n  b:\n    url: https://b.example\n");
    applyShipitConfigChange(runner, deps);
    expect(runner.emitMessage).toHaveBeenCalledWith({
      type: "hosted_previews", sessionId: "s1", previews: [{ name: "b", url: "https://b.example/" }],
    });
  });

  it("tells the viewer when a project without Compose gets it", () => {
    const runner = makeRunner();
    const workspaceDir = path.join(tmpDir, "workspace");
    fs.mkdirSync(workspaceDir);
    const deps = { ...makeDeps(""), sessionManager: { get: () => ({ workspaceDir }) } as unknown as SessionManager };
    setupServiceManager(runner, deps);
    fs.writeFileSync(path.join(workspaceDir, "shipit.yaml"), "compose: missing.yml\n");
    applyShipitConfigChange(runner, deps);
    expect(runner.emitMessage).toHaveBeenCalledWith({ type: "service_list", sessionId: "s1", services: [] });
  });

  it("treats a session with no remote as trusted (locally authored)", () => {
    const runner = makeRunner();
    const deps = makeDeps("");

    setupServiceManager(runner, deps);

    expect(runner.emitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "compose_not_configured", sessionId: "s1" }),
    );
  });
});

// The production relay from the worker's install decision into adoption (docs/288).
describe("setupServiceManager — activating a session with a pre-started warm stack", () => {
  function activateWarm(decision: "skipped" | "started") {
    repoStore.add(REMOTE);
    repoStore.setTrusted(REMOTE, true);
    fs.writeFileSync(path.join(tmpDir, "shipit.yaml"), "compose: docker-compose.yml\nagent:\n  install:\n    - npm ci\n");
    fs.writeFileSync(path.join(tmpDir, "docker-compose.yml"), "services:\n  web:\n    image: node:22\n");
    const runner = containerRunner("http://127.0.0.1:1");
    vi.spyOn(runner, "emitMessage").mockImplementation(() => undefined);
    vi.spyOn(runner, "setServiceManager").mockImplementation(() => undefined);
    vi.spyOn(runner, "runInstall").mockImplementation(async (_commands, opts) => {
      opts?.onWorkerDecision?.(decision);
      return { ok: true };
    });
    const mgr = Object.assign(new EventEmitter(), {
      preStartedWarm: true,
      installGateFailed: false,
      reconcile: vi.fn(async () => { /* no compose stack in tests */ }),
      stop: vi.fn(async () => { /* no compose stack in tests */ }),
      getServices: () => [],
      updateComposeConfig: vi.fn(() => false),
      setSecretsLoader: vi.fn(),
      setInstallRunning: vi.fn(() => true),
    });
    const deps = makeDeps(REMOTE);
    deps.serviceManagers.set("s1", mgr as unknown as ServiceManager);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    setupServiceManager(runner, deps);
    return { runner, mgr, log };
  }

  it("leaves the stack running when the worker skips the install", async () => {
    const { runner, mgr, log } = activateWarm("skipped");
    await vi.waitFor(() => expect(runner.runInstall).toHaveBeenCalled());
    await new Promise((r) => setImmediate(r));

    expect(mgr.setInstallRunning).not.toHaveBeenCalled();
    expect(log.mock.calls.map(([m]) => String(m))).toContainEqual(
      expect.stringMatching(/install-decision for s1 decision=skipped warm-stack=yes/),
    );
  });

  it("holds the gated services when the install really runs", async () => {
    const { runner, mgr } = activateWarm("started");
    await vi.waitFor(() => expect(runner.runInstall).toHaveBeenCalled());
    await new Promise((r) => setImmediate(r));

    expect(mgr.setInstallRunning).toHaveBeenNthCalledWith(1, true);
    expect(mgr.setInstallRunning).toHaveBeenNthCalledWith(2, false, { failed: false });
  });
});

describe("setupServiceManager — overlay publish gate", () => {
  function runnerWithInstall(): ContainerSessionRunner {
    fs.writeFileSync(path.join(tmpDir, "shipit.yaml"), "agent:\n  install:\n    - npm ci\n");
    return containerRunner("http://127.0.0.1:1");
  }

  async function publishCallsFor(outcome: {
    ok: boolean; unverified?: boolean;
  }): Promise<number> {
    repoStore.add(REMOTE);
    repoStore.setTrusted(REMOTE, true);
    const runner = runnerWithInstall();
    vi.spyOn(runner, "runInstall").mockResolvedValue(outcome);
    vi.spyOn(runner, "emitMessage").mockImplementation(() => undefined);
    const publishOverlayBases = vi.fn(async () => []);
    setupServiceManager(runner, { ...makeDeps(REMOTE), publishOverlayBases });
    await vi.waitFor(() => expect(runner.runInstall).toHaveBeenCalled());
    await new Promise((r) => setImmediate(r));
    return publishOverlayBases.mock.calls.length;
  }

  it("publishes when the install genuinely ran", async () => {
    expect(await publishCallsFor({ ok: true })).toBe(1);
  });

  it("does NOT publish an install that was never observed", async () => {
    expect(await publishCallsFor({ ok: true, unverified: true })).toBe(0);
  });

  async function logsForOutcomes(outcomes: DepDirPublishOutcome[]): Promise<
    { sessionId: string; source: string; text: string }[]
  > {
    repoStore.add(REMOTE);
    repoStore.setTrusted(REMOTE, true);
    const runner = runnerWithInstall();
    vi.spyOn(runner, "runInstall").mockResolvedValue({ ok: true });
    vi.spyOn(runner, "emitMessage").mockImplementation(() => undefined);
    const broadcastLog = vi.fn();
    const publishOverlayBases = vi.fn(async () => outcomes);
    setupServiceManager(runner, { ...makeDeps(REMOTE), publishOverlayBases, broadcastLog });
    await vi.waitFor(() => expect(publishOverlayBases).toHaveBeenCalled());
    await new Promise((r) => setImmediate(r));
    return broadcastLog.mock.calls
      .map((c) => ({ sessionId: String(c[0]), source: String(c[1]), text: String(c[2]) }))
      .filter((e) => e.text.startsWith("Dependency cache:"));
  }

  it("reports a failed dep-dir publish on a line an ops session may read", async () => {
    const lines = await logsForOutcomes([
      { depDir: "node_modules", outcome: "error", error: "tar exited with code 1" },
      { depDir: "tools/debug/node_modules", outcome: "error", error: "tar exited with code 1" },
      { depDir: "game/node_modules", outcome: "advanced", depth: 2, generation: 5 },
    ]);
    expect(lines).toEqual([{
      sessionId: "s1",
      source: "server",
      text: "Dependency cache: 2 of 3 dependency directories could not be snapshotted as a shared base."
        + " Later sessions of this repository reinstall instead of reusing it.",
    }]);
    expect(isOpsSafeLine(lines[0]?.text ?? "")).toBe(true);
    expect(lines[0]?.text).not.toMatch(/node_modules/);
  });

  it("stays quiet when every dep dir published or skipped for an ordinary reason", async () => {
    expect(await logsForOutcomes([
      { depDir: "node_modules", outcome: "skipped-equal" },
      { depDir: "game/node_modules", outcome: "created", depth: 1, generation: 1 },
    ])).toEqual([]);
  });
});

describe("applyShipitConfigChange", () => {
  function writeConfig(yaml: string): void {
    fs.writeFileSync(path.join(tmpDir, "shipit.yaml"), yaml);
  }

  function makeLiveDeps(mgr: unknown) {
    const deps = makeDeps("");
    deps.serviceManagers.set("s1", mgr as ServiceManager);
    return deps;
  }

  describe("plugin services on an activation round (docs/262)", () => {
    function makePluginManager(services: unknown[]) {
      return {
        ...makeFakeManager(),
        setPluginServices: vi.fn((next: unknown[]) =>
          JSON.stringify(next) !== JSON.stringify(services)),
        refreshSecretsStatus: vi.fn(async () => { /* no secrets store in tests */ }),
      };
    }

    it("reconciles once when the round changes the plugin services", async () => {
      writeConfig("compose: docker-compose.yml\n");
      const runner = makeRunner();
      const mgr = makePluginManager([]);
      const deps = {
        ...makeLiveDeps(mgr),
        resolvePluginServices: vi.fn(async () => [{ name: "probe" }] as never),
      };

      emitPluginReposUpdated(runner, deps)("s1");
      await vi.waitFor(() => expect(mgr.reconcile).toHaveBeenCalledTimes(1));
      expect(deps.resolvePluginServices).toHaveBeenCalledWith("s1", tmpDir);
    });

    it("does not reconcile when the round changes nothing", async () => {
      writeConfig("compose: docker-compose.yml\n");
      const runner = makeRunner();
      const mgr = makePluginManager([]);
      const deps = { ...makeLiveDeps(mgr), resolvePluginServices: vi.fn(async () => [] as never) };

      emitPluginReposUpdated(runner, deps)("s1");
      await vi.waitFor(() => expect(deps.resolvePluginServices).toHaveBeenCalled());
      expect(mgr.reconcile).not.toHaveBeenCalled();
    });

    it("gives a running agent the servers of a plugin that went live in the round (docs/327)", async () => {
      writeConfig("compose: docker-compose.yml\n");
      const runner = Object.assign(makeRunner(), { syncServiceMcp: vi.fn(async () => undefined) });
      const order: string[] = [];
      const mgr = {
        ...makePluginManager([]),
        setPluginServices: vi.fn(() => {
          order.push("setPluginServices");
          return false;
        }),
      };
      runner.syncServiceMcp.mockImplementation(async () => {
        order.push("syncServiceMcp");
      });
      const deps = { ...makeLiveDeps(mgr), resolvePluginServices: vi.fn(async () => [] as never) };

      emitPluginReposUpdated(runner, deps)("s1");
      await vi.waitFor(() => expect(runner.syncServiceMcp).toHaveBeenCalledTimes(1));

      // After the manager holds the round's services: the agent's set is read from it.
      expect(order).toEqual(["setPluginServices", "syncServiceMcp"]);
    });

    it("still tells viewers the round settled when there is no manager", () => {
      const runner = makeRunner();
      const deps = { ...makeDeps(""), resolvePluginServices: vi.fn(async () => [] as never) };

      emitPluginReposUpdated(runner, deps)("s1");
      expect(runner.emitMessage).toHaveBeenCalledWith({ type: "plugin_repos_updated", sessionId: "s1" });
      expect(deps.resolvePluginServices).not.toHaveBeenCalled();
    });
  });

  describe("plugin services on a project config change (docs/262 req 20)", () => {
    function makeRecordingManager(surfacedLastRound: unknown[]) {
      const calls: string[] = [];
      const mgr = {
        ...makeFakeManager(),
        reconcile: vi.fn(async () => { calls.push("reconcile"); }),
        setPluginServices: vi.fn((next: unknown[]) => {
          calls.push("setPluginServices");
          return JSON.stringify(next) !== JSON.stringify(surfacedLastRound);
        }),
      };
      return { mgr, calls };
    }

    it("re-resolves the plugin services before the reconcile runs the new file", async () => {
      writeConfig("compose: docker-compose.yml\n");
      const runner = makeRunner();
      const { mgr, calls } = makeRecordingManager([{ name: "probe" }]);
      const deps = { ...makeLiveDeps(mgr), resolvePluginServices: vi.fn(async () => [] as never) };

      applyShipitConfigChange(runner, deps);
      await vi.waitFor(() => expect(mgr.reconcile).toHaveBeenCalled());

      expect(deps.resolvePluginServices).toHaveBeenCalledWith("s1", tmpDir);
      expect(calls).toEqual(["setPluginServices", "reconcile"]);
    });

    it("tells viewers to refetch when the re-resolution changed the set", async () => {
      writeConfig("compose: docker-compose.yml\n");
      const runner = makeRunner();
      const { mgr } = makeRecordingManager([{ name: "probe" }]);
      const deps = { ...makeLiveDeps(mgr), resolvePluginServices: vi.fn(async () => [] as never) };

      applyShipitConfigChange(runner, deps);
      await vi.waitFor(() => expect(mgr.reconcile).toHaveBeenCalled());

      expect(runner.emitMessage).toHaveBeenCalledWith({
        type: "plugin_repos_updated",
        sessionId: "s1",
      });
    });

    it("says nothing extra when the set is unchanged, and still reconciles", async () => {
      writeConfig("compose: docker-compose.yml\n");
      const runner = makeRunner();
      const { mgr } = makeRecordingManager([]);
      const deps = { ...makeLiveDeps(mgr), resolvePluginServices: vi.fn(async () => [] as never) };

      applyShipitConfigChange(runner, deps);
      await vi.waitFor(() => expect(mgr.reconcile).toHaveBeenCalled());

      expect(runner.emitMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "plugin_repos_updated" }),
      );
    });

    it("reconciles anyway when the resolution itself fails", async () => {
      writeConfig("compose: docker-compose.yml\n");
      const runner = makeRunner();
      const { mgr } = makeRecordingManager([]);
      const deps = {
        ...makeLiveDeps(mgr),
        resolvePluginServices: vi.fn(async () => { throw new Error("docker is away"); }),
      };

      applyShipitConfigChange(runner, deps);

      await vi.waitFor(() => expect(mgr.reconcile).toHaveBeenCalled());
      expect(mgr.setPluginServices).not.toHaveBeenCalled();
    });
  });

  // `start()` clears a manager's disposal, so a reconcile after the stop starts a stack that nothing stops.
  describe("a manager that lost the session while its reconcile waited", () => {
    const flushStackQueue = () => serializeStackOp("s1", async () => {});

    /** An earlier stack operation of the session, which the one under test waits behind. */
    function holdStackQueue() {
      let finish = (): void => {};
      const gate = new Promise<void>((resolve) => { finish = resolve; });
      const earlier = serializeStackOp("s1", () => gate);
      return async (): Promise<void> => {
        finish();
        await earlier;
        await flushStackQueue();
      };
    }

    function composeSession() {
      const clone = path.join(tmpDir, "session", "workspace");
      fs.mkdirSync(clone, { recursive: true });
      fs.writeFileSync(path.join(clone, "docker-compose.yml"), "services:\n  web:\n    image: node:22\n");
      fs.writeFileSync(path.join(clone, "shipit.yaml"), "compose: docker-compose.yml\n");
      return makeDeps(undefined, clone);
    }

    function heldResolution() {
      let release = (): void => {};
      const resolvePluginServices = vi.fn(() => new Promise<never>((resolve) => {
        release = () => resolve([{ name: "probe" }] as never);
      }));
      return { resolvePluginServices, release: () => release() };
    }

    function makePluginManager() {
      return { ...makeFakeManager(), setPluginServices: vi.fn(() => true) };
    }

    it("is not reconciled after a config change, when it was taken out during the plugin resolution", async () => {
      writeConfig("compose: docker-compose.yml\n");
      const mgr = makePluginManager();
      const held = heldResolution();
      const deps = { ...makeLiveDeps(mgr), resolvePluginServices: held.resolvePluginServices };

      applyShipitConfigChange(makeRunner(), deps);
      await vi.waitFor(() => expect(held.resolvePluginServices).toHaveBeenCalled());
      deps.serviceManagers.delete("s1");
      held.release();
      await flushStackQueue();

      expect(mgr.reconcile).not.toHaveBeenCalled();
    });

    it("is not reconciled after a config change, when it was taken out while the reconcile was in the queue", async () => {
      writeConfig("compose: docker-compose.yml\n");
      const mgr = makeFakeManager();
      const deps = makeLiveDeps(mgr);
      const releaseQueue = holdStackQueue();

      applyShipitConfigChange(makeRunner(), deps);
      deps.serviceManagers.delete("s1");
      await releaseQueue();

      expect(mgr.reconcile).not.toHaveBeenCalled();
    });

    it("is not reconciled when another manager has the session by then", async () => {
      writeConfig("compose: docker-compose.yml\n");
      const mgr = makeFakeManager();
      const next = makeFakeManager();
      const deps = makeLiveDeps(mgr);
      const releaseQueue = holdStackQueue();

      applyShipitConfigChange(makeRunner(), deps);
      deps.serviceManagers.set("s1", next as unknown as ServiceManager);
      await releaseQueue();

      expect(mgr.reconcile).not.toHaveBeenCalled();
      expect(next.reconcile).not.toHaveBeenCalled();
    });

    it("is not reconciled after a plugin round, when it was taken out during the plugin resolution", async () => {
      writeConfig("compose: docker-compose.yml\n");
      const mgr = { ...makePluginManager(), refreshSecretsStatus: vi.fn(async () => {}) };
      const held = heldResolution();
      const deps = { ...makeLiveDeps(mgr), resolvePluginServices: held.resolvePluginServices };

      emitPluginReposUpdated(makeRunner(), deps)("s1");
      await vi.waitFor(() => expect(held.resolvePluginServices).toHaveBeenCalled());
      deps.serviceManagers.delete("s1");
      held.release();
      await flushStackQueue();

      expect(mgr.reconcile).not.toHaveBeenCalled();
    });

    it("is not reconciled by an adoption that has no container, when it was taken out before its turn", async () => {
      const mgr = Object.assign(new EventEmitter(), { ...makeFakeManager(), preStartedWarm: true });
      const deps = makeLiveDeps(mgr);
      const releaseQueue = holdStackQueue();

      adoptExistingServiceManager(makeRunner(), mgr as unknown as ServiceManager, { ...deps, installPromise: null, onInstallDecision: () => {} });
      await new Promise((resolve) => setImmediate(resolve));
      deps.serviceManagers.delete("s1");
      await releaseQueue();

      expect(mgr.reconcile).not.toHaveBeenCalled();
    });

    it("does not get its session network reset by an adoption that has no container", async () => {
      const mgr = Object.assign(new EventEmitter(), { ...makeFakeManager(), updateEgressContainment: () => true });
      const deps = makeLiveDeps(mgr);
      const resetSessionNetwork = vi.fn(async () => {});

      adoptExistingServiceManager(makeRunner(), mgr as unknown as ServiceManager, {
        ...deps, installPromise: null, onInstallDecision: () => {}, resetSessionNetwork,
      });
      deps.serviceManagers.delete("s1");
      await new Promise((resolve) => setImmediate(resolve));
      await flushStackQueue();

      expect(mgr.stop).toHaveBeenCalledTimes(1);
      expect(resetSessionNetwork).not.toHaveBeenCalled();
      expect(mgr.reconcile).not.toHaveBeenCalled();
    });

    it("is not started for the first time, when it was taken out before its turn", async () => {
      const start = vi.spyOn(ServiceManager.prototype, "start").mockResolvedValue();
      const deps = composeSession();
      const releaseQueue = holdStackQueue();

      try {
        setupServiceManager(makeRunner(), deps);
        expect(deps.serviceManagers.has("s1")).toBe(true);
        await new Promise((resolve) => setImmediate(resolve));
        deps.serviceManagers.delete("s1");
        await releaseQueue();

        expect(start).not.toHaveBeenCalled();
      } finally {
        start.mockRestore();
      }
    });

    it("is still started for the first time when it has the session", async () => {
      const start = vi.spyOn(ServiceManager.prototype, "start").mockResolvedValue();

      try {
        setupServiceManager(makeRunner(), composeSession());
        await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      } finally {
        start.mockRestore();
      }
    });
  });

  it("reconciles when only the compose file's contents changed", async () => {
    writeConfig("compose: docker-compose.yml\n");
    const runner = makeRunner();
    const mgr = makeFakeManager();

    applyShipitConfigChange(runner, makeLiveDeps(mgr));
    await vi.waitFor(() => expect(mgr.reconcile).toHaveBeenCalled());

    expect(mgr.updateComposeConfig).toHaveBeenCalledWith(
      { file: "docker-compose.yml", dockerSocket: false },
      { noProjectCompose: false },
    );
    expect(mgr.composeFile).toBe("docker-compose.yml");
  });

  it("adopts a new compose path from shipit.yaml before reconciling", async () => {
    writeConfig("compose:\n  file: deploy/compose.yml\n  docker-socket: true\n");
    const runner = makeRunner();
    const mgr = makeFakeManager();

    applyShipitConfigChange(runner, makeLiveDeps(mgr));
    await vi.waitFor(() => expect(mgr.reconcile).toHaveBeenCalled());

    expect(mgr.composeFile).toBe("deploy/compose.yml");
    expect(mgr.dockerSocket).toBe(true);
  });

  it("tears the stack down when the compose block is removed", () => {
    writeConfig("agent:\n  install: npm ci\n");
    const runner = makeRunner();
    const deps = makeLiveDeps(makeFakeManager());

    applyShipitConfigChange(runner, deps);

    expect(deps.serviceManagers.has("s1")).toBe(false);
    expect(deps.composeNotConfigured.has("s1")).toBe(true);
    expect(runner.emitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "compose_not_configured", sessionId: "s1" }),
    );
  });

  it("reports no failure of a reconcile that ends after the compose block was removed", async () => {
    writeConfig("compose: docker-compose.yml\n");
    const runner = makeRunner();
    let fail = (_err: Error): void => undefined;
    const mgr = { ...makeFakeManager(), reconcile: vi.fn(() => new Promise<void>((_resolve, reject) => { fail = reject; })) };
    const deps = makeLiveDeps(mgr);
    applyShipitConfigChange(runner, deps);
    await vi.waitFor(() => expect(mgr.reconcile).toHaveBeenCalled());

    writeConfig("agent:\n  install: npm ci\n");
    applyShipitConfigChange(runner, deps);
    fail(new Error("late refusal"));
    await serializeStackOp("s1", async () => {});

    expect(runner.emitMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "compose_error", message: "late refusal" }),
    );
  });

  it("shows a shipit.yaml warning again after the empty service list of a reconcile", async () => {
    writeConfig("compose: docker-compose.yml\nno-such-key: 1\n");
    const runner = makeRunner();
    const mgr = makeFakeManager();
    mgr.reconcile.mockImplementation(async () => { runner.emitMessage({ type: "service_list", sessionId: "s1", services: [] }); });

    applyShipitConfigChange(runner, makeLiveDeps(mgr));
    await vi.waitFor(() => expect(mgr.reconcile).toHaveBeenCalled());
    await serializeStackOp("s1", async () => {});

    const sent = (runner.emitMessage.mock.calls as [{ type: string; message?: string }][]).map(([m]) => m);
    expect(sent.at(-1)).toMatchObject({ type: "compose_error", message: expect.stringContaining("no-such-key") as string });
  });

  it("clears the error of a failed stack when the compose block is removed", () => {
    writeConfig("agent:\n  install: npm ci\n");
    const runner = makeRunner();

    applyShipitConfigChange(runner, makeLiveDeps(Object.assign(makeFakeManager(), { startError: "refused" })));

    expect(runner.emitMessage).toHaveBeenCalledWith({ type: "compose_error", sessionId: "s1", message: "" });
  });

  it("keeps the running stack when the incoming shipit.yaml is invalid", () => {
    expectInvalidShipitConfig(() => {
      writeConfig("compose: [not, a, path]\n");
    });
    const runner = makeRunner();
    const mgr = makeFakeManager();

    applyShipitConfigChange(runner, makeLiveDeps(mgr));

    expect(mgr.reconcile).not.toHaveBeenCalled();
    expect(runner.emitMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "compose_error",
        message: expect.stringContaining("keeping the previous configuration") as unknown as string,
      }),
    );
  });

  it("reports an invalid shipit.yaml at setup, and clears the report once the file is valid", () => {
    expectInvalidShipitConfig(() => {
      writeConfig("compose: [not, a, path]\n");
    });
    const runner = makeRunner();
    const deps = makeDeps("");

    setupServiceManager(runner, deps);

    expect(deps.composeWarnings.get("s1")).toContain("shipit.yaml is invalid");
    expect(runner.emitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "compose_error", sessionId: "s1", message: deps.composeWarnings.get("s1") }),
    );

    writeConfig("agent:\n  install: npm ci\n");
    applyShipitConfigChange(runner, deps);
    expect(deps.composeWarnings.has("s1")).toBe(false);
    expect(runner.emitMessage).toHaveBeenCalledWith({ type: "compose_error", sessionId: "s1", message: "" });
  });

  it.each(["new", "adopted"])("keeps a shipit.yaml warning for later viewers with a %s Compose stack", (stack) => {
    const workspaceDir = path.join(tmpDir, "workspace");
    fs.mkdirSync(workspaceDir);
    const file = path.join(workspaceDir, "shipit.yaml");
    fs.writeFileSync(file, "compose: missing.yml\nno-such-key: 1\n");
    const deps = makeDeps("", workspaceDir);
    if (stack === "adopted") {
      const mgr = Object.assign(makeFakeManager(), { on: vi.fn(), setSecretsLoader: vi.fn() });
      deps.serviceManagers.set("s1", mgr as unknown as ServiceManager);
    }
    const runner = makeRunner();

    setupServiceManager(runner, deps);

    expect(deps.serviceManagers.has("s1")).toBe(true);
    expect(deps.composeWarnings.get("s1")).toContain("no-such-key");

    fs.writeFileSync(file, "compose: missing.yml\n");
    applyShipitConfigChange(runner, deps);
    expect(deps.composeWarnings.has("s1")).toBe(false);
    expect(runner.emitMessage).toHaveBeenCalledWith({ type: "compose_error", sessionId: "s1", message: "" });
  });

  it("keeps the report of an invalid shipit.yaml that becomes unreadable, with one dispose listener", () => {
    expectInvalidShipitConfig(() => {
      writeConfig("compose: [not, a, path]\n");
    });
    const runner = makeRunner();
    const deps = makeDeps("");
    setupServiceManager(runner, deps);
    const listeners = vi.mocked(runner.on).mock.calls.length;
    applyShipitConfigChange(runner, deps);
    expect(vi.mocked(runner.on).mock.calls).toHaveLength(listeners);

    fs.rmSync(path.join(tmpDir, "shipit.yaml"));
    fs.mkdirSync(path.join(tmpDir, "shipit.yaml"));
    applyShipitConfigChange(runner, deps);
    expect(deps.composeWarnings.get("s1")).toContain("shipit.yaml is invalid");
    expect(deps.composeNotConfigured.has("s1")).toBe(false);
    fs.rmdirSync(path.join(tmpDir, "shipit.yaml"));
  });

  it.each(["compose: other.yml\n", "agent:\n  install: npm ci\n"])("applies a corrected shipit.yaml to a stack retained while it was invalid: %j", (corrected) => {
    expectInvalidShipitConfig(() => {
      writeConfig("compose: [not, a, path]\n");
    });
    const runner = makeRunner();
    const mgr = Object.assign(makeFakeManager(), { on: vi.fn(), setSecretsLoader: vi.fn(), getServices: () => [] });
    const deps = makeLiveDeps(mgr);
    setupServiceManager(runner, deps);
    expect(runner.setServiceManager).not.toHaveBeenCalled();
    expect(deps.composeWarnings.get("s1")).toContain("shipit.yaml is invalid");

    // Unreadable reads as empty, and must not count as the correction.
    fs.rmSync(path.join(tmpDir, "shipit.yaml"));
    fs.mkdirSync(path.join(tmpDir, "shipit.yaml"));
    applyShipitConfigChange(runner, deps);
    expect(deps.serviceManagers.has("s1")).toBe(true);
    expect(deps.composeNotConfigured.has("s1")).toBe(false);
    expect(deps.composeWarnings.get("s1")).toContain("shipit.yaml is invalid");
    fs.rmdirSync(path.join(tmpDir, "shipit.yaml"));

    writeConfig(corrected);
    applyShipitConfigChange(runner, deps);
    if (corrected.startsWith("compose")) {
      expect(runner.setServiceManager).toHaveBeenCalledWith(mgr);
      expect(mgr.composeFile).toBe("other.yml");
      applyShipitConfigChange(runner, deps);
      expect(runner.setServiceManager).toHaveBeenCalledTimes(1);
    } else {
      expect(deps.serviceManagers.has("s1")).toBe(false);
      expect(mgr.stop).toHaveBeenCalled();
    }
    expect(deps.composeWarnings.has("s1")).toBe(false);
  });

  describe("a stack retained while shipit.yaml was invalid", () => {
    function refuseSetup(extra: Record<string, unknown> = {}) {
      expectInvalidShipitConfig(() => {
        writeConfig("compose: [not, a, path]\n");
      });
      const runner = makeRunner();
      const mgr = Object.assign(makeFakeManager(), { on: vi.fn(), off: vi.fn(), setSecretsLoader: vi.fn() }, extra);
      const deps = makeLiveDeps(mgr);
      mgr.startError = "an earlier Compose failure";
      setupServiceManager(runner, deps);
      const disposeListeners = () =>
        vi.mocked(runner.on).mock.calls.filter(([event]) => (event as string) === "disposed").map(([, fn]) => fn as () => void);
      return { runner, mgr, deps, disposeListeners };
    }

    it("reconciles only after the stop for a changed network policy", async () => {
      let stopped!: () => void;
      const stop = vi.fn(async () => new Promise<void>((resolve) => { stopped = resolve; }));
      const { runner, mgr, deps } = refuseSetup({ stop, updateEgressContainment: vi.fn(() => true) });

      writeConfig("compose: other.yml\n");
      applyShipitConfigChange(runner, deps);
      expect(stop).toHaveBeenCalledTimes(1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mgr.reconcile).not.toHaveBeenCalled();

      stopped();
      await vi.waitFor(() => expect(mgr.reconcile).toHaveBeenCalledTimes(1));
    });

    it("holds a second change back until that stop is done", async () => {
      let stopped!: () => void;
      const stop = vi.fn(async () => new Promise<void>((resolve) => { stopped = resolve; }));
      const { runner, mgr, deps } = refuseSetup({ stop, updateEgressContainment: vi.fn(() => true) });
      writeConfig("compose: other.yml\n");
      applyShipitConfigChange(runner, deps);
      writeConfig("compose: third.yml\n");
      applyShipitConfigChange(runner, deps);
      await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mgr.reconcile).not.toHaveBeenCalled();
      stopped();
      await vi.waitFor(() => expect(mgr.reconcile).toHaveBeenCalled());
    });

    it("queues plugin changes of the same setup behind that stop", async () => {
      let stopped!: () => void;
      const stop = vi.fn(async () => new Promise<void>((resolve) => { stopped = resolve; }));
      const { runner, mgr, deps } = refuseSetup({
        stop,
        updateEgressContainment: vi.fn(() => true),
        setPluginServices: vi.fn(() => true),
        refreshSecretsStatus: vi.fn(async () => { /* no secrets store in tests */ }),
      });
      writeConfig("compose: other.yml\n");
      applyShipitConfigChange(runner, {
        ...deps,
        resolvePluginServices: vi.fn(async () => [] as never),
        activatePluginRepos: vi.fn((sessionId: string, _dir: string, settled: (id: string) => void) => settled(sessionId)) as never,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mgr.reconcile).not.toHaveBeenCalled();
      stopped();
      await vi.waitFor(() => expect(mgr.reconcile).toHaveBeenCalled());
    });

    it("gets the corrected file from the next runner too", async () => {
      const { mgr, deps } = refuseSetup();
      writeConfig("compose: other.yml\n");
      setupServiceManager(makeRunner(), deps);
      expect(mgr.composeFile).toBe("other.yml");
      await vi.waitFor(() => expect(mgr.reconcile).toHaveBeenCalledTimes(1));
    });

    it("reconciles with the plugin services of the corrected file", async () => {
      const setPluginServices = vi.fn((_services: unknown) => true);
      const { runner, mgr, deps } = refuseSetup({ setPluginServices });
      writeConfig("compose: other.yml\n");
      applyShipitConfigChange(runner, { ...deps, resolvePluginServices: vi.fn(async () => [] as never) });
      await vi.waitFor(() => expect(mgr.reconcile).toHaveBeenCalledTimes(1));
      expect(setPluginServices).toHaveBeenCalledTimes(1);
      expect(setPluginServices.mock.invocationCallOrder[0]).toBeLessThan(mgr.reconcile.mock.invocationCallOrder[0]);
    });

    it("is not revived by a correction that was overtaken by the removal of Compose", async () => {
      let resolved!: () => void;
      const resolvePluginServices = vi.fn(async () => { await new Promise<void>((r) => { resolved = r; }); return [] as never; });
      const { runner, mgr, deps } = refuseSetup({ setPluginServices: vi.fn(() => true) });
      writeConfig("compose: other.yml\n");
      applyShipitConfigChange(runner, { ...deps, resolvePluginServices });
      await vi.waitFor(() => expect(resolvePluginServices).toHaveBeenCalled());
      writeConfig("agent:\n  install: npm ci\n");
      applyShipitConfigChange(runner, deps);
      resolved();
      await vi.waitFor(() => expect(runner.emitMessage).toHaveBeenCalledWith({ type: "plugin_repos_updated", sessionId: "s1" }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mgr.reconcile).not.toHaveBeenCalled();
    });

    it("is the only stack that setup removes: another one waits for an edit", () => {
      writeConfig("agent:\n  install: npm ci\n");
      const mgr = makeFakeManager();
      const deps = makeLiveDeps(mgr);
      setupServiceManager(makeRunner(), deps);
      expect(deps.serviceManagers.has("s1")).toBe(true);
      expect(mgr.stop).not.toHaveBeenCalled();
    });

    it("is stopped by the next runner when the corrected file has no Compose", () => {
      const { mgr, deps } = refuseSetup();
      writeConfig("agent:\n  install: npm ci\n");
      setupServiceManager(makeRunner(), deps);
      expect(deps.serviceManagers.has("s1")).toBe(false);
      expect(mgr.stop).toHaveBeenCalledTimes(1);
    });

    it("activates plugins and reports a missing Compose section once", () => {
      const { runner, deps } = refuseSetup();
      writeConfig("agent:\n  install: npm ci\n");
      runner.emitMessage.mockClear();
      const activatePluginRepos = vi.fn();
      applyShipitConfigChange(runner, { ...deps, activatePluginRepos });
      expect(activatePluginRepos).toHaveBeenCalledTimes(1);
      expect(runner.emitMessage.mock.calls.filter(([m]) => (m as { type: string }).type === "compose_not_configured")).toHaveLength(1);
    });

    it("is corrected from one read of the file", () => {
      const { runner, mgr, deps } = refuseSetup();
      writeConfig("agent:\n  install: npm ci\n");
      runner.emitMessage.mockClear();
      let lookups = 0;
      const get = deps.sessionManager.get.bind(deps.sessionManager);
      deps.sessionManager.get = (id) => {
        if (++lookups === 2) expectInvalidShipitConfig(() => { writeConfig("compose: [not, a, path]\n"); });
        return get(id);
      };
      applyShipitConfigChange(runner, deps);
      expect(lookups).toBe(2);
      expect(mgr.stop).toHaveBeenCalledTimes(1);
      expect(runner.emitMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("is invalid") }),
      );
    });

    it("keeps the reason of a failed reconcile for a viewer that attaches later", async () => {
      const { runner, mgr, deps } = refuseSetup({
        emit: vi.fn(),
        reconcile: vi.fn(async () => { throw new Error("no such file: other.yml"); }),
      });
      writeConfig("compose: other.yml\n");
      applyShipitConfigChange(runner, deps);
      await vi.waitFor(() => expect(mgr.startError).toBe("no such file: other.yml"));
    });

    it("reconciles once where the network policy is unchanged", async () => {
      const { runner, mgr, deps } = refuseSetup();
      writeConfig("compose: docker-compose.yml\n");
      applyShipitConfigChange(runner, deps);
      await vi.waitFor(() => expect(mgr.reconcile).toHaveBeenCalledTimes(1));
    });

    it("is stopped with a runner that never adopted it", () => {
      const { mgr, deps, disposeListeners } = refuseSetup();
      for (const fn of disposeListeners()) fn();
      expect(deps.serviceManagers.has("s1")).toBe(false);
      expect(mgr.stop).toHaveBeenCalledTimes(1);
    });

    it("reports the configuration error, once for each invalid edit", () => {
      const { runner, mgr, deps, disposeListeners } = refuseSetup();
      expect(mgr.startError).toBeNull();
      const before = disposeListeners().length;
      runner.emitMessage.mockClear();
      applyShipitConfigChange(runner, deps);
      expect(runner.emitMessage).toHaveBeenCalledTimes(1);
      expect(disposeListeners()).toHaveLength(before);
    });
  });

  it("falls back to full setup when no ServiceManager exists yet", () => {
    writeConfig("agent:\n  install: npm ci\n");
    const runner = makeRunner();
    const deps = makeDeps("");

    applyShipitConfigChange(runner, deps);

    expect(deps.composeNotConfigured.has("s1")).toBe(true);
  });

  it("re-runs agent.install when the command list changes", () => {
    writeConfig("compose: docker-compose.yml\nagent:\n  install:\n    - npm ci\n    - npx prisma generate\n");
    const runner = containerRunner("http://0.0.0.0:0");
    runner.setDepReinstallInputs(["npm ci"], ["package-lock.json"]);
    const requestDepReinstall = vi.spyOn(runner, "requestDepReinstall").mockImplementation(() => { /* no worker */ });

    applyShipitConfigChange(runner, makeLiveDeps(makeFakeManager()));

    expect(runner.appliedInstallCommands).toEqual(["npm ci", "npx prisma generate"]);
    expect(requestDepReinstall).toHaveBeenCalled();
    runner.dispose({ force: true });
  });

  it("does not re-run agent.install when the command list is unchanged", () => {
    writeConfig("compose: docker-compose.yml\nagent:\n  install: npm ci\n");
    const runner = containerRunner("http://0.0.0.0:0");
    runner.setDepReinstallInputs(["npm ci"], ["package-lock.json"]);
    const requestDepReinstall = vi.spyOn(runner, "requestDepReinstall").mockImplementation(() => { /* no worker */ });

    applyShipitConfigChange(runner, makeLiveDeps(makeFakeManager()));

    expect(requestDepReinstall).not.toHaveBeenCalled();
    runner.dispose({ force: true });
  });
});

describe("applyShipitConfigChange — compose-removal is gated on a trustworthy read", () => {
  it("tears down when shipit.yaml is genuinely absent", () => {
    const runner = makeRunner();
    const deps = makeDeps("");
    deps.serviceManagers.set("s1", makeFakeManager() as unknown as ServiceManager);

    applyShipitConfigChange(runner, deps);

    expect(deps.serviceManagers.has("s1")).toBe(false);
    expect(deps.composeNotConfigured.has("s1")).toBe(true);
  });

  it("keeps the stack when shipit.yaml exists but cannot be read", () => {
    const runner = makeRunner();
    const deps = makeDeps("");
    const mgr = makeFakeManager();
    deps.serviceManagers.set("s1", mgr as unknown as ServiceManager);

    const yamlPath = path.join(tmpDir, "shipit.yaml");
    fs.writeFileSync(yamlPath, "compose: docker-compose.yml\n");
    const realReadFileSync = fs.readFileSync;
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation(((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof p === "string" && p === yamlPath) {
        const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      return (realReadFileSync as unknown as (...a: unknown[]) => unknown)(p, ...rest);
    }) as unknown as typeof fs.readFileSync);

    try {
      applyShipitConfigChange(runner, deps);
    } finally {
      spy.mockRestore();
    }

    expect(deps.serviceManagers.has("s1")).toBe(true);
    expect(deps.composeNotConfigured.has("s1")).toBe(false);
    expect(mgr.stop).not.toHaveBeenCalled();
    expect(mgr.reconcile).not.toHaveBeenCalled();
  });
});

describe("setupServiceManager threads serviceEnvDir to the secrets resolver (planning#292)", () => {
  it("writes service env files under the deps' root, never into the clone", async () => {
    const sessionDir = path.join(tmpDir, "session");
    const clone = path.join(sessionDir, "workspace");
    fs.mkdirSync(clone, { recursive: true });
    fs.writeFileSync(
      path.join(clone, "docker-compose.yml"),
      "services:\n  api:\n    image: node:20\n    x-shipit-secrets:\n      - DATABASE_URL\n",
    );
    fs.writeFileSync(path.join(clone, "shipit.yaml"), "compose: docker-compose.yml\n");
    const serviceEnvDir = path.join(tmpDir, "service-env");

    const runner = makeRunner();
    const deps = { ...makeDeps(undefined, clone), serviceEnvDir };

    setupServiceManager(runner, deps);

    const mgr = deps.serviceManagers.get("s1");
    expect(mgr).toBeDefined();
    await mgr!.refreshSecrets();

    expect(fs.existsSync(path.join(serviceEnvDir, "s1", ".env.api"))).toBe(true);
    expect(fs.existsSync(path.join(clone, ".shipit"))).toBe(false);
  });
});

describe("content-key reporting (install-content-key.ts)", () => {
  function makeClone(): string {
    const clone = path.join(tmpDir, "session", "workspace");
    fs.mkdirSync(clone, { recursive: true });
    return clone;
  }

  function makeContainerRunner(clone: string): ContainerSessionRunner {
    const runner = containerRunner("http://0.0.0.0:0", clone);
    vi.spyOn(runner, "requestDepReinstall").mockImplementation(() => { /* no worker */ });
    return runner;
  }

  function makeCloneDeps(clone: string) {
    const deps = makeDeps(undefined, clone);
    deps.serviceManagers.set("s1", makeFakeManager() as unknown as ServiceManager);
    return deps;
  }

  it("records a non-content-keyable install so diagnostics can report it", () => {
    const clone = makeClone();
    fs.writeFileSync(
      path.join(clone, "shipit.yaml"),
      "compose: docker-compose.yml\nagent:\n  install:\n    - npm ci\n    - npm run build\n",
    );
    const runner = makeContainerRunner(clone);

    applyShipitConfigChange(runner, makeCloneDeps(clone));

    expect(installContentKeyDiagnostic(clone)?.commands).toEqual(["npm ci", "npm run build"]);
    runner.dispose({ force: true });
  });

  it("stops reporting when install-inputs is added, though agent.install is unchanged", () => {
    const clone = makeClone();
    const install = "compose: docker-compose.yml\nagent:\n  install:\n    - npm ci\n    - npx prisma generate\n";
    fs.writeFileSync(path.join(clone, "shipit.yaml"), install);
    const runner = makeContainerRunner(clone);
    const deps = makeCloneDeps(clone);

    applyShipitConfigChange(runner, deps);
    expect(installContentKeyDiagnostic(clone)).not.toBeNull();

    fs.writeFileSync(
      path.join(clone, "shipit.yaml"),
      `${install}  install-inputs: [package.json, package-lock.json, prisma/schema.prisma]\n`,
    );
    applyShipitConfigChange(runner, deps);

    expect(installContentKeyDiagnostic(clone)).toBeNull();
    runner.dispose({ force: true });
  });

  it("detects at first setup, not only on a later config change", () => {
    const clone = makeClone();
    fs.writeFileSync(
      path.join(clone, "shipit.yaml"),
      "agent:\n  install:\n    - npm ci\n    - npm run build\n",
    );
    const runner = makeContainerRunner(clone);
    vi.spyOn(runner, "runInstall").mockResolvedValue({ ok: true });
    const deps = makeDeps(undefined, clone);

    setupServiceManager(runner, deps);

    expect(installContentKeyDiagnostic(clone)?.commands).toEqual(["npm ci", "npm run build"]);
    runner.dispose({ force: true });
  });

  it("says nothing for a pure dependency install", () => {
    const clone = makeClone();
    fs.writeFileSync(
      path.join(clone, "shipit.yaml"),
      "compose: docker-compose.yml\nagent:\n  install: npm ci\n",
    );
    const runner = makeContainerRunner(clone);

    applyShipitConfigChange(runner, makeCloneDeps(clone));

    expect(installContentKeyDiagnostic(clone)).toBeNull();
    runner.dispose({ force: true });
  });
});

describe("trackComposeStop — onStopped", () => {
  it("does not fire while the stop is still in flight", async () => {
    const { trackComposeStop } = await import("./service-manager-setup.js");
    let release!: () => void;
    const mgr = { stop: () => new Promise<void>((resolve) => { release = resolve; }) };
    const onStopped = vi.fn();

    trackComposeStop(new Map(), "sess-x", mgr, { onStopped });
    await Promise.resolve();
    expect(onStopped).not.toHaveBeenCalled();

    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(onStopped).toHaveBeenCalledTimes(1);
  });

  it("does not fire when the stop fails, because the previews are still up", async () => {
    const { trackComposeStop } = await import("./service-manager-setup.js");
    const mgr = { stop: () => Promise.reject(new Error("compose down failed")) };
    const onStopped = vi.fn();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    trackComposeStop(new Map(), "sess-x", mgr, { onStopped });
    await new Promise((r) => setTimeout(r, 0));

    expect(onStopped).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("does not report a throwing callback as a failed stop", async () => {
    const { trackComposeStop } = await import("./service-manager-setup.js");
    const mgr = { stop: () => Promise.resolve() };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    trackComposeStop(new Map(), "sess-x", mgr, {
      onStopped: () => { throw new Error("broadcast blew up"); },
    });
    await new Promise((r) => setTimeout(r, 0));

    // Earlier tests' background compose starts can still log into this spy.
    const own = errors.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith("[compose:sess-x]"));
    expect(own).toEqual([
      "[compose:sess-x] onStopped callback threw:",
    ]);
    errors.mockRestore();
  });
});

describe("joinSessionNetworkEndpoints", () => {
  const NETWORK = "shipit-session-abc";

  function makeJoiner(opts: { agentFails?: boolean; orchestratorFails?: boolean } = {}) {
    const joined: string[] = [];
    const joiner = {
      connectToNetwork: async (_sessionId: string, name: string) => {
        if (opts.agentFails) throw new Error("No container found for session abc");
        joined.push(`agent:${name}`);
      },
      dockerClient: {
        getNetwork: (name: string) => ({
          connect: async () => {
            if (opts.orchestratorFails) throw new Error("network not found");
            joined.push(`orchestrator:${name}`);
            return undefined;
          },
        }),
      },
    };
    return { joiner, joined };
  }

  it("attaches both endpoints ShipIt owns", async () => {
    const { joiner, joined } = makeJoiner();

    await joinSessionNetworkEndpoints(joiner, "abc", NETWORK);

    expect(joined.sort()).toEqual([`agent:${NETWORK}`, `orchestrator:${NETWORK}`]);
  });

  it("still attaches the orchestrator when the agent join fails, and reports the failure", async () => {
    const { joiner, joined } = makeJoiner({ agentFails: true });

    await expect(joinSessionNetworkEndpoints(joiner, "abc", NETWORK)).rejects.toThrow(
      "No container found",
    );

    // Nothing else ever re-attaches the orchestrator; the poller's heal repairs only the agent.
    expect(joined).toEqual([`orchestrator:${NETWORK}`]);
  });

  it("keeps the agent join when the orchestrator's own attach fails", async () => {
    const { joiner, joined } = makeJoiner({ orchestratorFails: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(joinSessionNetworkEndpoints(joiner, "abc", NETWORK)).resolves.toBeUndefined();

    warn.mockRestore();
    expect(joined).toEqual([`agent:${NETWORK}`]);
  });

  describe("when Compose has not created the network", () => {
    const missing = () => {
      throw new Error(`(HTTP code 404) network or container is not found - network ${NETWORK} not found`);
    };
    const joiner = {
      connectToNetwork: async () => missing(),
      dockerClient: { getNetwork: () => ({ connect: async () => missing() }) },
    };

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("is not a failure for a join that follows no up", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      await expect(
        joinSessionNetworkEndpoints(joiner, "abc", NETWORK, { networkExpected: false }),
      ).resolves.toBeUndefined();

      expect(warn).not.toHaveBeenCalled();
    });

    it("is a failure on both endpoints for a join that follows an up", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      await expect(joinSessionNetworkEndpoints(joiner, "abc", NETWORK)).rejects.toThrow(
        `network ${NETWORK} not found`,
      );

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain("Failed to connect orchestrator to");
    });

    it("still reports an error that names a different network", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const other = () => {
        throw new Error("(HTTP code 500) server error - No such network: shipit-egress-abc");
      };
      const otherNetwork = {
        connectToNetwork: async () => other(),
        dockerClient: { getNetwork: () => ({ connect: async () => other() }) },
      };

      await expect(
        joinSessionNetworkEndpoints(otherNetwork, "abc", NETWORK, { networkExpected: false }),
      ).rejects.toThrow("shipit-egress-abc");

      expect(warn).toHaveBeenCalledTimes(1);
    });

    it("still reports a different failure of a join that follows no up", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const noContainer = {
        connectToNetwork: async () => { throw new Error("No container found for session abc"); },
        dockerClient: {
          getNetwork: () => ({ connect: async () => { throw new Error("connect ECONNREFUSED /var/run/docker.sock"); } }),
        },
      };

      await expect(
        joinSessionNetworkEndpoints(noContainer, "abc", NETWORK, { networkExpected: false }),
      ).rejects.toThrow("No container found");

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[1]).toContain("ECONNREFUSED");
    });
  });
});

// A selection gate can stop choosing the session's scope, which leaves it with no overlay.
describe("applyOverlayDepDirsForSession — clearing a set the services still hold", () => {
  function deps(provisioned: { depDir: string; volumeName: string }[] | null) {
    return {
      containerManager: {
        provisionedOverlayDepDirs: () => provisioned,
        // The re-derivation a missing record falls back to; the pnpm gate returns exactly this.
        prepareOverlaySpecs: async () => [],
        dockerClient: {},
        consumeOverlayVolumesRecreated: () => false,
      } as unknown as Parameters<typeof applyOverlayDepDirsForSession>[2]["containerManager"],
      session: { remoteUrl: REMOTE, kind: "repo" } as unknown as SessionInfo,
      workspaceDir: tmpDir,
    };
  }

  it("reports the change so the caller reconciles the services onto the plain directories", async () => {
    const mgr = { setOverlayDepDirs: vi.fn(() => true) } as unknown as ServiceManager;

    expect(await applyOverlayDepDirsForSession("s1", mgr, deps([]))).toBe(true);
    expect(mgr.setOverlayDepDirs).toHaveBeenCalledWith([]);
  });

  it("reports nothing when the services already had no overlay", async () => {
    const mgr = { setOverlayDepDirs: vi.fn(() => false) } as unknown as ServiceManager;

    expect(await applyOverlayDepDirsForSession("s1", mgr, deps([]))).toBe(false);
  });

  // An empty re-derivation is not authoritative: with no container record it may simply be the
  // selection gate answering, and replacing a known set from that would unmount a live overlay.
  it("never clears the set when there is no container record", async () => {
    const mgr = { setOverlayDepDirs: vi.fn(() => true) } as unknown as ServiceManager;

    expect(await applyOverlayDepDirsForSession("s1", mgr, deps(null))).toBe(false);
    expect(mgr.setOverlayDepDirs).not.toHaveBeenCalled();
  });
});

describe("dockerSocketGrantFor", () => {
  const granted = { allowsDockerSocket: (url: string) => url === "https://github.com/o/granted" };
  const session = (patch: Partial<SessionInfo>): SessionInfo => ({ id: "s1", ...patch }) as SessionInfo;

  it("follows the repository's setting", () => {
    expect(dockerSocketGrantFor(session({ remoteUrl: "https://github.com/o/granted" }), granted)).toBe("granted");
    expect(dockerSocketGrantFor(session({ remoteUrl: "https://github.com/o/other" }), granted)).toBe("not_granted");
  });

  it("gives a sandbox no grant, whatever address its workspace names", () => {
    expect(dockerSocketGrantFor(
      session({ kind: "sandbox", remoteUrl: "https://github.com/o/granted" }),
      granted,
    )).toBe("no_repository");
  });

  it("gives a session with no repository no grant", () => {
    expect(dockerSocketGrantFor(session({}), granted)).toBe("no_repository");
    expect(dockerSocketGrantFor(undefined, granted)).toBe("no_repository");
  });
});

describe("the confined Compose runner a session gets (docs/318)", () => {
  it("translates the service-env directory to its configured Docker-host path", async () => {
    const serviceEnvDir = "/var/lib/shipit-env";
    const { daemonPath } = buildConfinedCompose("s1", "/workspace/sessions/s1/workspace", {
      containerManager: null,
      serviceEnvDir,
      composeHelperConfig: { serviceEnvHostDir: "/srv/shipit/service-env" },
    });
    expect(await daemonPath(`${serviceEnvDir}/s1/.env.api`)).toBe("/srv/shipit/service-env/s1/.env.api");
  });

  it("gives plugin readers a fresh read per call, with the session's grant and ops flag", async () => {
    const clone = path.join(tmpDir, "session", "workspace");
    fs.mkdirSync(clone, { recursive: true });
    fs.writeFileSync(path.join(clone, "docker-compose.yml"), "services: {}\n");
    const access = projectComposeAccessFor("s1", clone, {
      containerManager: null,
      serviceEnvDir: path.join(tmpDir, "service-env"),
      sessionManager: { get: () => ({ kind: "ops", workspaceDir: clone }) } as unknown as SessionManager,
      repoStore,
    });
    expect((await access.readProjectFile("docker-compose.yml")).toString()).toBe("services: {}\n");
    fs.writeFileSync(path.join(clone, "docker-compose.yml"), "services:\n  web: {image: x}\n");
    expect((await access.readProjectFile("docker-compose.yml")).toString()).toContain("web");
    expect(access.opsSession).toBe(true);
    expect(access.dockerSocketGrant()).toBe("no_repository");
  });
});

describe("buildServiceManager image wiring (docs/352-session-image-isolation)", () => {
  it("downloads through the installation's one image store", async () => {
    const clone = path.join(tmpDir, "session", "workspace");
    fs.mkdirSync(clone, { recursive: true });
    fs.writeFileSync(path.join(clone, "shipit.yaml"), "compose: docker-compose.yml\n");
    const sessionImages = testSessionImages(new FakeImageStore());
    const mgr = buildServiceManager({
      sessionId: "s1", workspaceDir: clone, session: undefined, shipitConfig: resolveShipitConfig(clone),
      deps: { ...makeDeps(undefined), sessionImages },
    });
    expect((mgr as unknown as { sessionImages?: unknown }).sessionImages).toBe(sessionImages);
  });
});

describe("buildServiceManager egress wiring (docs/319-api-reach-through-host)", () => {
  const contain = async (): Promise<void> => undefined;

  function build(contained: boolean, isolated: boolean): ServiceManager {
    const containerManager = {
      isNetworkIsolated: () => isolated,
      isEgressContained: () => contained,
      isEgressDnsContained: () => false,
      isEgressProxyContained: () => false,
      dockerClient: {},
    } as unknown as SessionContainerManager;
    const clone = path.join(tmpDir, "session", "workspace");
    fs.mkdirSync(clone, { recursive: true });
    return buildServiceManager({
      sessionId: "s1",
      workspaceDir: clone,
      session: undefined,
      shipitConfig: resolveShipitConfig(clone),
      deps: { ...makeDeps(undefined), containerManager },
    });
  }

  // No change is reported only when the call matches what the manager was built with.
  it("wires the open firewall for an open session with the local block", () => {
    expect(build(false, true).updateEgressContainment(contain, false, false, undefined, "open")).toBe(false);
  });

  it("keeps the contained firewall for a contained session", () => {
    expect(build(true, true).updateEgressContainment(contain, false, false, undefined, "contained")).toBe(false);
  });

  it("wires no firewall when the session is not isolated", () => {
    expect(build(false, false).updateEgressContainment(undefined, false, false)).toBe(false);
  });
});
