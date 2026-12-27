import { describe, it, expect, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { ServiceManager } from "./service-manager.js";

const spawnCalls: string[][] = [];
const procs: (EventEmitter & { stdout: EventEmitter; stderr: EventEmitter })[] = [];

vi.mock("node:child_process", () => ({
  spawn: (_cmd: string, args: string[]) => {
    spawnCalls.push(args);
    const proc = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => void;
      pid: number;
    };
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};
    // killChild skips processes without a PID.
    proc.pid = 4242;
    procs.push(proc);
    return proc;
  },
}));

const { LogStore } = await import("./log-store.js");
const { FakeConfinedCompose, testServiceManager } = await import("./compose-test-helpers.js");
const { composeProjectName } = await import("./compose-stack-reaper.js");
const { MAX_LOG_FOLLOWER_REARMS } = await import("./service-manager.js");

const MANUAL_COMPOSE =
  "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n    x-shipit-preview: manual\n";

function followerArgs(name: string): string[] | undefined {
  return [...spawnCalls].reverse().find((a) => {
    const i = a.indexOf("logs");
    return i >= 0 && a[i + 1] === "-f" && a[a.length - 1] === name;
  });
}

function sinceOf(args: string[]): string | null {
  const i = args.indexOf("--since");
  return i >= 0 ? args[i + 1] : null;
}

describe("ServiceManager log-follower replay window (#2426)", () => {
  let tmpDir: string | undefined;
  let storeRoot: string | undefined;
  let logStore: InstanceType<typeof LogStore> | undefined;

  afterEach(async () => {
    // Log writes are queued; one that lands during the delete makes it fail.
    await logStore?.drain();
    spawnCalls.length = 0;
    procs.length = 0;
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    if (storeRoot) fs.rmSync(storeRoot, { recursive: true, force: true });
    tmpDir = storeRoot = logStore = undefined;
    vi.restoreAllMocks();
  });

  function makeManager() {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "svc-follow-"));
    storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "svc-follow-store-"));
    const workspaceDir = path.join(tmpDir, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "docker-compose.yml"), MANUAL_COMPOSE);

    const store = logStore = new LogStore(storeRoot);
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir,
      serviceEnvDir: path.join(tmpDir, "service-env"),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner: async (args: string[]) => {
        if (args.includes("up")) spawnCalls.push(["__up__"]);
      },
      composeQuery: async () => {
        spawnCalls.push(["__query__"]);
        return "";
      },
      pollIntervalMs: 0,
      logStore: store,
    });
    return { mgr, logStore: store };
  }

  async function seedChannel(logStore: InstanceType<typeof LogStore>): Promise<void> {
    logStore.append("test-session", "service:web", "line from the previous container\n");
    await logStore.drain();
  }

  it("replays what the new container printed while the restart finished", async () => {
    const { mgr, logStore } = makeManager();
    await mgr.start();
    await seedChannel(logStore);
    spawnCalls.length = 0;

    const before = new Date().toISOString();
    await mgr.restartService("web");

    const args = followerArgs("web");
    expect(args).toBeDefined();
    expect(args).not.toContain("0");
    const since = sinceOf(args!);
    expect(since).not.toBeNull();
    expect(since! >= before).toBe(true);

    await mgr.stop();
  });

  it("keeps a character whose bytes arrive in two chunks", async () => {
    const { mgr, logStore } = makeManager();
    await mgr.start();
    mgr.streamLogs("web");

    const { stdout, stderr } = procs.at(-1)!;
    const arrow = Buffer.from("→\n");
    stdout.emit("data", arrow.subarray(0, 1));
    stderr.emit("data", Buffer.from("warning\n"));
    stdout.emit("data", arrow.subarray(1));

    expect(mgr.getLogBuffer("web")).toBe("warning\n→\n");
    await logStore.drain();
    expect(logStore.snapshotText("test-session", "service:web", 1000)).toBe("warning\n→\n");
    await mgr.stop();
  });

  it("still follows from now when no `up` armed a window", async () => {
    const { mgr, logStore } = makeManager();
    await mgr.start();
    await seedChannel(logStore);
    spawnCalls.length = 0;

    mgr.streamLogs("web");

    const args = followerArgs("web")!;
    expect(sinceOf(args)).toBeNull();
    expect(args.slice(args.indexOf("--tail"), args.indexOf("--tail") + 2)).toEqual(["--tail", "0"]);

    await mgr.stop();
  });

  it("drops an anchor no follower claimed, so a later re-attach cannot replay it", async () => {
    const { mgr, logStore } = makeManager();
    await mgr.start();
    await seedChannel(logStore);
    spawnCalls.length = 0;

    const armed = mgr as unknown as {
      armLogFollowerSince: (n: string[]) => void;
      disarmLogFollowerSince: (n: string[]) => void;
      followerSince: Map<string, string>;
    };
    armed.armLogFollowerSince(["web"]);
    armed.disarmLogFollowerSince(["web"]);
    expect(armed.followerSince.has("web")).toBe(false);

    mgr.streamLogs("web");
    expect(sinceOf(followerArgs("web")!)).toBeNull();

    await mgr.stop();
  });

  it("keeps the anchor for the retry path, whose follower attaches at the poll", async () => {
    const { mgr, logStore } = makeManager();
    await mgr.start();
    await seedChannel(logStore);
    spawnCalls.length = 0;

    const armed = mgr as unknown as {
      armLogFollowerSince: (n: string[]) => void;
      followerSince: Map<string, string>;
    };
    armed.armLogFollowerSince(["web"]);
    mgr.streamLogs("web");

    expect(sinceOf(followerArgs("web")!)).not.toBeNull();

    await mgr.stop();
  });

  it("replays full history the first time, before the store is seeded", async () => {
    const { mgr } = makeManager();
    await mgr.start();
    spawnCalls.length = 0;

    await mgr.startService("web");

    const args = followerArgs("web")!;
    expect(sinceOf(args)).toBeNull();
    expect(args.slice(args.indexOf("--tail"), args.indexOf("--tail") + 2)).toEqual(["--tail", "1000"]);

    await mgr.stop();
  });

  it("attaches the follower between the `up` and the poll that follows it", async () => {
    const { mgr, logStore } = makeManager();
    await mgr.start();
    await seedChannel(logStore);
    spawnCalls.length = 0;

    await mgr.restartService("web");

    const idxOf = (marker: string) => spawnCalls.findIndex((a) => a[0] === marker);
    const followerIdx = spawnCalls.findIndex((a) => {
      const i = a.indexOf("logs");
      return i >= 0 && a[i + 1] === "-f";
    });
    const upIdx = idxOf("__up__");
    expect(upIdx).toBeGreaterThanOrEqual(0);
    expect(followerIdx).toBeGreaterThan(upIdx);
    const pollIdx = spawnCalls.findIndex((a, i) => a[0] === "__query__" && i > upIdx);
    expect(pollIdx).toBeGreaterThan(followerIdx);

    await mgr.stop();
  });

  it("follows by project name, with no model file", async () => {
    const { mgr } = makeManager();
    await mgr.start();

    mgr.streamLogs("web");

    const args = followerArgs("web")!;
    expect(args.slice(0, args.indexOf("logs"))).toEqual(["compose", "-p", composeProjectName("test-session")]);
    await mgr.stop();
  });

  describe("when a follower attaches before the start has finished", () => {
    let onBuild: () => Promise<void>;
    let onUp: () => Promise<void>;
    let onPoll: () => Promise<void>;

    async function makeBuildingManager(compose = MANUAL_COMPOSE): Promise<ServiceManager> {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "svc-follow-"));
      storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "svc-follow-store-"));
      const workspaceDir = path.join(tmpDir, "workspace");
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.writeFileSync(path.join(workspaceDir, "docker-compose.yml"), compose.replace("image: node:20", "build: ."));
      onBuild = onUp = onPoll = () => Promise.resolve();
      logStore = new LogStore(storeRoot);
      await seedChannel(logStore);
      return testServiceManager({
        sessionId: "test-session",
        workspaceDir,
        serviceEnvDir: path.join(tmpDir, "service-env"),
        composeConfig: { file: "docker-compose.yml", dockerSocket: false },
        fakeConfined: new FakeConfinedCompose({
          workspaceDir,
          runner: () => onUp(),
          buildRunner: () => onBuild(),
        }),
        composeRunner: () => Promise.resolve(),
        composeQuery: async () => {
          const during = onPoll;
          onPoll = () => Promise.resolve();
          await during();
          return "";
        },
        pollIntervalMs: 0,
        logStore,
      });
    }

    const print = (text: string): void => { procs.at(-1)!.stdout.emit("data", Buffer.from(text)); };
    // Docker ends the follower of a service that has no running container.
    const end = (): void => { procs.at(-1)!.emit("close", 0); };
    const containerStarted = (mgr: ServiceManager): Promise<void> =>
      mgr.refreshServices([{ service: "web", state: "running", ref: "abc", oneOff: false }]);

    /** The replay start of each follower so far. */
    function windows(): (string | null)[] {
      return spawnCalls.filter((a) => a[a.indexOf("logs") + 1] === "-f").map(sinceOf);
    }

    async function startedManager(): Promise<ServiceManager> {
      const mgr = await makeBuildingManager();
      await mgr.start();
      spawnCalls.length = 0;
      return mgr;
    }

    it("replays from the `up` when a follower printed the old container's lines during the build", async () => {
      const mgr = await startedManager();
      onBuild = async () => {
        await mgr.reconcile();
        print("old container\n");
        await new Promise((resolve) => { setTimeout(resolve, 5); });
      };

      await mgr.startService("web");

      const [interim, final] = windows();
      expect(windows()).toEqual([expect.any(String), expect.any(String)]);
      expect(final! > interim!).toBe(true);
      await mgr.stop();
    });

    it("replays from before the build when no follower printed during it", async () => {
      const mgr = await startedManager();
      let built = "";
      onBuild = async () => {
        await new Promise((resolve) => { setTimeout(resolve, 5); });
        built = new Date().toISOString();
      };

      await mgr.startService("web");

      expect(windows()).toEqual([expect.any(String)]);
      expect(windows()[0]! < built).toBe(true);
      await mgr.stop();
    });

    it("keeps a follower that attached during the `up` and printed", async () => {
      const mgr = await startedManager();
      end();
      onUp = async () => {
        await containerStarted(mgr);
        print("first line\n");
      };

      await mgr.startService("web");

      expect(windows()).toEqual([expect.any(String)]);
      await mgr.stop();
    });

    it("replays the same window when that follower was silent", async () => {
      const mgr = await startedManager();
      end();
      onUp = () => containerStarted(mgr);

      await mgr.startService("web");

      const [early] = windows();
      expect(early).toEqual(expect.any(String));
      expect(windows()).toEqual([early, early]);
      await mgr.stop();
    });

    it("replays the same window when a reconcile's follower ended before the container started", async () => {
      const mgr = await startedManager();
      end();
      onUp = async () => {
        await mgr.reconcile();
        end();
      };

      await mgr.startService("web");

      const [early] = windows();
      expect(early).toEqual(expect.any(String));
      expect(windows()).toEqual([early, early]);
      await mgr.stop();
    });

    it("does not count the last lines of the old container as the new one's", async () => {
      const mgr = await startedManager();
      onUp = () => {
        print("old container stops\n");
        return Promise.resolve();
      };

      await mgr.startService("web");

      expect(windows()).toEqual([expect.any(String)]);
      await mgr.stop();
    });

    it("replays a container that crashed right after the install gate opened", async () => {
      const mgr = await makeBuildingManager(MANUAL_COMPOSE.replace("manual", "auto"));
      mgr.setInstallRunning(true);
      await mgr.start();
      end();
      spawnCalls.length = 0;

      mgr.setInstallRunning(false);

      await vi.waitFor(() => { expect(windows()).toEqual([expect.any(String)]); });
      await mgr.stop();
    });

    const retry = (mgr: ServiceManager): Promise<void> =>
      (mgr as unknown as { runRetryNow(name: string): Promise<void> }).runRetryNow("web");

    it("replays a container that crashed right after a retry", async () => {
      const mgr = await startedManager();
      end();

      await retry(mgr);

      expect(windows()).toEqual([expect.any(String)]);
      await mgr.stop();
    });

    it("keeps the output of a crash that a follower already printed during a retry", async () => {
      const mgr = await startedManager();
      end();
      onUp = async () => {
        await containerStarted(mgr);
        print("Error: no database\n");
        end();
      };

      await retry(mgr);

      expect(windows()).toEqual([expect.any(String)]);
      expect(mgr.getLogBuffer("web")).toContain("Error: no database");
      await mgr.stop();
    });

    it("attaches nothing when a Stop came during the poll of a retry", async () => {
      const mgr = await startedManager();
      end();
      onPoll = () => mgr.stopService("web");

      await retry(mgr);

      expect(windows()).toEqual([]);
      await mgr.stop();
    });

    it("still attaches after every follower failed during the `up`", async () => {
      const mgr = await startedManager();
      end();
      onUp = async () => {
        for (let i = 0; i < MAX_LOG_FOLLOWER_REARMS; i++) {
          await containerStarted(mgr);
          procs.at(-1)!.stderr.emit("data", Buffer.from("cannot connect\n"));
          end();
        }
      };

      await mgr.startService("web");

      expect(windows()).toHaveLength(MAX_LOG_FOLLOWER_REARMS + 1);
      await mgr.stop();
    });
  });
});
