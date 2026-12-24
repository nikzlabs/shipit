import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { ServiceManager } from "./service-manager.js";
import { composeProjectName } from "./compose-stack-reaper.js";

const spawnCalls: string[][] = [];
const followers: { stdout: EventEmitter }[] = [];
let snapshotStdout = "";
let snapshotShouldError = false;

vi.mock("node:child_process", () => ({
  spawn: (_cmd: string, args: string[]) => {
    spawnCalls.push(args);
    const proc = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => void;
    };
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};
    const logsIdx = args.indexOf("logs");
    const isFollow = logsIdx >= 0 && args[logsIdx + 1] === "-f";
    if (isFollow) followers.push(proc);
    if (logsIdx >= 0 && !isFollow) {
      queueMicrotask(() => {
        if (snapshotShouldError) {
          proc.emit("error", new Error("docker missing"));
          return;
        }
        if (snapshotStdout) proc.stdout.emit("data", Buffer.from(snapshotStdout));
        proc.emit("close", 0);
      });
    }
    return proc;
  },
}));

const { LogStore } = await import("./log-store.js");
const { FakeConfinedCompose, testServiceManager } = await import("./compose-test-helpers.js");

describe("ServiceManager.snapshotLogs", () => {
  let tmpDir: string;

  afterEach(() => {
    spawnCalls.length = 0;
    snapshotStdout = "";
    snapshotShouldError = false;
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeManager(logStore?: InstanceType<typeof LogStore>): ServiceManager {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "svc-snap-"));
    const workspaceDir = path.join(tmpDir, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(
      path.join(workspaceDir, "docker-compose.yml"),
      "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n",
    );
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir,
      serviceEnvDir: path.join(tmpDir, "service-env"),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner: () => Promise.resolve(),
      pollIntervalMs: 0,
      ...(logStore ? { logStore } : {}),
    });
    (mgr as unknown as { services: Map<string, { name: string }> }).services.set("web", { name: "web" });
    return mgr;
  }

  it("returns a fresh `logs --tail` snapshot, not the in-memory buffer", async () => {
    const mgr = makeManager();
    (mgr as unknown as { logBuffers: Map<string, string> }).logBuffers.set("web", "STALE\n");

    snapshotStdout = "line one\nline two\nline three\n";
    const out = await mgr.snapshotLogs("web", 500);

    expect(out).toBe(snapshotStdout);
    const snapArgs = spawnCalls.find((a) => a.includes("logs"));
    expect(snapArgs).toBeDefined();
    expect(snapArgs).toContain("--tail");
    expect(snapArgs).toContain("500");
    const logsIdx = snapArgs!.indexOf("logs");
    expect(snapArgs![logsIdx + 1]).not.toBe("-f");
    expect(snapArgs!.slice(0, logsIdx)).toEqual(["compose", "-p", composeProjectName("test-session")]);
  });

  it("prefers the durable LogStore as the source of truth (docs/192), without spawning docker", async () => {
    const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "svc-snap-store-"));
    try {
      const logStore = new LogStore(storeRoot);
      const mgr = makeManager(logStore);
      snapshotStdout = "DOCKER STALE\n";
      logStore.append("test-session", "service:web", "durable line one\ndurable line two\n");
      await logStore.drain();

      const out = await mgr.snapshotLogs("web");
      expect(out).toBe("durable line one\ndurable line two\n");
      expect(spawnCalls.find((a) => a.includes("logs"))).toBeUndefined();
    } finally {
      fs.rmSync(storeRoot, { recursive: true, force: true });
    }
  });

  async function seededManager(storeRoot: string, lineCount: number): Promise<ServiceManager> {
    const logStore = new LogStore(storeRoot);
    const mgr = makeManager(logStore);
    const stored = Array.from({ length: lineCount }, (_, i) => `line ${i + 1}\n`).join("");
    logStore.append("test-session", "service:web", stored);
    await logStore.drain();
    return mgr;
  }

  it("returns only the last `lines` lines of the LogStore snapshot", async () => {
    const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "svc-snap-tail-"));
    try {
      const mgr = await seededManager(storeRoot, 10);

      expect(await mgr.snapshotLogs("web", 3)).toBe("line 8\nline 9\nline 10\n");
      expect(await mgr.snapshotLogs("web", 50)).toBe(
        Array.from({ length: 10 }, (_, i) => `line ${i + 1}\n`).join(""),
      );
      expect(spawnCalls.find((a) => a.includes("logs"))).toBeUndefined();
    } finally {
      fs.rmSync(storeRoot, { recursive: true, force: true });
    }
  });

  it("applies no line limit to the LogStore snapshot when `lines` is not given", async () => {
    const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "svc-snap-default-"));
    try {
      const mgr = await seededManager(storeRoot, 2500);

      const out = await mgr.snapshotLogs("web");
      expect(out.split("\n").filter(Boolean)).toHaveLength(2500);
      expect(out.startsWith("line 1\n")).toBe(true);
    } finally {
      fs.rmSync(storeRoot, { recursive: true, force: true });
    }
  });

  it("falls back to `docker logs` before the store is seeded", async () => {
    const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "svc-snap-empty-"));
    try {
      const mgr = makeManager(new LogStore(storeRoot));
      snapshotStdout = "from docker\n";
      const out = await mgr.snapshotLogs("web");
      expect(out).toBe("from docker\n");
      const snapArgs = spawnCalls.find((a) => a.includes("logs"));
      expect(snapArgs).toBeDefined();
      expect(snapArgs![snapArgs!.indexOf("--tail") + 1]).toBe("2000");
    } finally {
      fs.rmSync(storeRoot, { recursive: true, force: true });
    }
  });

  it("returns empty string for an unknown service without spawning docker", async () => {
    const mgr = makeManager();
    const out = await mgr.snapshotLogs("nope");
    expect(out).toBe("");
    expect(spawnCalls).toHaveLength(0);
  });

  it("falls back to the in-memory ring buffer when the snapshot command errors", async () => {
    const mgr = makeManager();
    (mgr as unknown as { logBuffers: Map<string, string> }).logBuffers.set("web", "buffered fallback\n");

    snapshotShouldError = true;
    await expect(mgr.snapshotLogs("web")).resolves.toBe("buffered fallback\n");
  });

  it.each([
    ["errors", true],
    ["prints nothing", false],
  ])("applies `lines` to the in-memory fallback when the snapshot command %s", async (_case, shouldError) => {
    const mgr = makeManager();
    (mgr as unknown as { logBuffers: Map<string, string> }).logBuffers.set("web", "one\ntwo\nthree\n");

    snapshotShouldError = shouldError;
    await expect(mgr.snapshotLogs("web", 1)).resolves.toBe("three\n");
  });
});

describe("ServiceManager.snapshotLogs around a start", () => {
  const MARKER = /^\[shipit\] ---- Start requested, \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} UTC ----$/;
  const CHANNEL = "service:web";
  let tmpDir: string;
  let logStore: InstanceType<typeof LogStore>;
  let mgr: ServiceManager;
  let onBuild: (output: (chunk: string) => void) => Promise<void>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "svc-snap-start-"));
    const workspaceDir = path.join(tmpDir, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(
      path.join(workspaceDir, "docker-compose.yml"),
      "services:\n  web:\n    build: .\n    ports: ['3000:3000']\n    x-shipit-preview: manual\n",
    );
    logStore = new LogStore(path.join(tmpDir, "store"));
    onBuild = () => Promise.resolve();
    mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir,
      serviceEnvDir: path.join(tmpDir, "service-env"),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      fakeConfined: new FakeConfinedCompose({
        workspaceDir,
        runner: () => Promise.resolve(),
        buildRunner: (_args, _cwd, onOutput) => onBuild((chunk) => onOutput?.(chunk)),
      }),
      composeRunner: () => Promise.resolve(),
      composeQuery: () => Promise.resolve(""),
      pollIntervalMs: 0,
      logStore,
    });
    await mgr.start();
    spawnCalls.length = 0;
    followers.length = 0;
  });

  afterEach(async () => {
    await mgr.stop();
    await logStore.drain();
    spawnCalls.length = 0;
    followers.length = 0;
    snapshotStdout = "";
    snapshotShouldError = false;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function store(text: string): Promise<void> {
    logStore.append("test-session", CHANNEL, text);
    await logStore.drain();
  }

  async function snapshotLines(lines?: number): Promise<string[]> {
    return (await mgr.snapshotLogs("web", lines)).split("\n").filter(Boolean);
  }

  async function containerPrints(text: string): Promise<void> {
    followers.at(-1)!.stdout.emit("data", Buffer.from(text));
    await logStore.drain();
  }

  it("shows the build output so far after the older history and a start marker", async () => {
    await store("old container\n");
    let during: string[] = [];
    let duringTail: string[] = [];
    onBuild = async (output) => {
      output("#4 RUN apt-get update\n#5 exporting layers\n");
      during = await snapshotLines();
      duringTail = await snapshotLines(1);
    };

    await mgr.startService("web");

    expect(during).toEqual([
      "old container",
      expect.stringMatching(MARKER),
      "[compose] #4 RUN apt-get update",
      "[compose] #5 exporting layers",
    ]);
    expect(duringTail).toEqual(["[compose] #5 exporting layers"]);
  });

  it("keeps the marker, and not the build output, once the new container runs", async () => {
    await store("old container without a final newline");
    let during: string[] = [];
    onBuild = async (output) => {
      output("#4 RUN apt-get update\n");
      during = await snapshotLines();
    };

    await mgr.startService("web");
    await containerPrints("new container\n");

    expect(during[0]).toBe("old container without a final newline");
    expect(await snapshotLines()).toEqual([
      "old container without a final newline",
      expect.stringMatching(MARKER),
      "new container",
    ]);
  });

  it("keeps the build output when a follower attaches to the old container during the build", async () => {
    await store("old container\n");
    let during: string[] = [];
    onBuild = async (output) => {
      output("#4 RUN apt-get update\n");
      mgr.streamLogs("web");
      await containerPrints("old container, still running\n");
      during = await snapshotLines();
    };

    await mgr.startService("web");

    expect(during).toEqual([
      "old container",
      "old container, still running",
      expect.stringMatching(MARKER),
      "[compose] #4 RUN apt-get update",
    ]);
  });

  it("shows a failed build until the container prints again", async () => {
    await store("old container\n");
    mgr.streamLogs("web");
    onBuild = (output) => {
      output("#4 ERROR: exit code 1\n");
      return Promise.reject(new Error("build failed"));
    };

    await expect(mgr.startService("web")).rejects.toThrow("build failed");
    expect(await snapshotLines()).toEqual([
      "old container",
      expect.stringMatching(MARKER),
      "[compose] #4 ERROR: exit code 1",
    ]);

    await containerPrints("old container, still running\n");
    expect(await snapshotLines()).toEqual([
      "old container",
      "old container, still running",
    ]);
  });

  it("stores nothing before the first container, so its backlog is still replayed", async () => {
    const live: string[] = [];
    mgr.on("service_log", (_name, text) => live.push(text.trim()));
    let during: string[] = [];
    onBuild = async (output) => {
      output("#4 RUN apt-get update\n");
      during = await snapshotLines();
    };

    await mgr.startService("web");

    const expected = [expect.stringMatching(MARKER), "[compose] #4 RUN apt-get update"];
    expect(live).toEqual(expected);
    expect(during).toEqual(expected);
    await logStore.drain();
    expect(logStore.hasChannel("test-session", CHANNEL)).toBe(false);
    const follow = spawnCalls.find((a) => a[a.indexOf("logs") + 1] === "-f")!;
    expect(follow.slice(follow.indexOf("--tail"), follow.indexOf("--tail") + 2)).toEqual(["--tail", "1000"]);
    expect(follow).not.toContain("--since");
  });

  it("adds the build output to Docker's own log when the store is empty", async () => {
    snapshotStdout = "old container\n";
    let during: string[] = [];
    onBuild = async (output) => {
      output("#4 RUN apt-get update\n");
      during = await snapshotLines();
    };

    await mgr.startService("web");

    expect(during).toEqual([
      "old container",
      expect.stringMatching(MARKER),
      "[compose] #4 RUN apt-get update",
    ]);
  });

  function holdBuilds(): { print: (chunk: string) => void; end: () => void }[] {
    const builds: { print: (chunk: string) => void; end: () => void }[] = [];
    onBuild = (print) => new Promise((resolve) => { builds.push({ print, end: resolve }); });
    return builds;
  }

  it("keeps the output of overlapping starts apart", async () => {
    await store("old container\n");
    const builds = holdBuilds();
    const first = mgr.startService("web");
    await vi.waitFor(() => { expect(builds).toHaveLength(1); });
    const second = mgr.startService("web");
    await vi.waitFor(() => { expect(builds).toHaveLength(2); });

    builds[1].print("#1 second build\n");
    builds[0].print("#9 first build, late\n");
    builds[0].end();
    await first;
    await logStore.drain();

    expect(await snapshotLines()).toEqual([
      "old container",
      expect.stringMatching(MARKER),
      expect.stringMatching(MARKER),
      "[compose] #1 second build",
    ]);
    builds[1].end();
    await second;
  });

  it("keeps the output of a build that a reconcile does not cancel", async () => {
    await store("old container\n");
    const builds = holdBuilds();
    const starting = mgr.startService("web");
    await vi.waitFor(() => { expect(builds).toHaveLength(1); });
    builds[0].print("#4 before\n");

    await mgr.reconcile();
    builds[0].print("#5 after\n");

    expect(await snapshotLines()).toEqual([
      "old container",
      expect.stringMatching(MARKER),
      "[compose] #4 before",
      "[compose] #5 after",
    ]);
    builds[0].end();
    await starting;
  });

  it("drops what a build prints after the stack stopped", async () => {
    await store("old container\n");
    const builds = holdBuilds();
    const starting = mgr.startService("web");
    await vi.waitFor(() => { expect(builds).toHaveLength(1); });

    await mgr.stop();
    builds[0].print("#5 after the stop\n");
    builds[0].end();
    await starting;

    expect(await snapshotLines()).toEqual(["old container"]);
  });

  it("marks the start after a container that first prints during the build", async () => {
    onBuild = async () => {
      mgr.streamLogs("web");
      await containerPrints("old container, first line\n");
    };

    await mgr.startService("web");
    await containerPrints("new container\n");

    expect(await snapshotLines()).toEqual([
      "old container, first line",
      expect.stringMatching(MARKER),
      "new container",
    ]);
  });

  it.each([
    ["errors", true],
    ["prints nothing", false],
  ])("shows the build output once when the store is empty and Docker %s", async (_case, shouldError) => {
    snapshotShouldError = shouldError;
    let during: string[] = [];
    onBuild = async (output) => {
      output("#4 RUN apt-get update\n");
      mgr.streamLogs("web");
      during = await snapshotLines();
    };

    await mgr.startService("web");

    expect(during).toEqual([expect.stringMatching(MARKER), "[compose] #4 RUN apt-get update"]);
  });
});
