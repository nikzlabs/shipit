import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { archiveSession, discardWarmSession } from "./session.js";
import { SessionManager } from "../sessions.js";
import { DatabaseManager } from "../../shared/database.js";
import { createTestDatabaseManager } from "../integration_tests/test-helpers.js";
import { pluginStateDir } from "../plugin-state.js";
import { sessionStateDir } from "../session-state-dir.js";
import type { SessionRunnerRegistry } from "../session-runner.js";

let tmpDir: string;
let dbManager: DatabaseManager;
let sessionManager: SessionManager;
let runnerRegistry: SessionRunnerRegistry;
const remoteUrl = "https://github.com/test-user/test-repo.git";
const getBareCacheDir = (_url: string) => "/fake/repo-cache/abc123";

function makeSession(workspaceDir: string): string {
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, "marker"), "x");
  const id = "sess-1";
  sessionManager.track(id, "Test session", workspaceDir);
  sessionManager.setRemoteUrl(id, remoteUrl);
  return id;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync("/tmp/shipit-session-archive-test-");
  dbManager = createTestDatabaseManager();
  sessionManager = new SessionManager(dbManager);
  runnerRegistry = {
    get: () => undefined,
    dispose: vi.fn(() => undefined),
  } as unknown as SessionRunnerRegistry;
});

afterEach(() => {
  dbManager.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("archiveSession container teardown", () => {
  it("destroys the agent container before unlinking the workspace dir", async () => {
    const workspaceDir = path.join(tmpDir, "ws");
    const sessionId = makeSession(workspaceDir);

    const events: string[] = [];
    const containerManager = {
      destroy: vi.fn(async (id: string) => {
        events.push(`destroy(${id})`);
        expect(fs.existsSync(workspaceDir)).toBe(true);
        // docs/354-session-timers — no timer may start the session again from here on.
        expect(sessionManager.isArchiving(id)).toBe(true);
      }),
    };

    const realRm = fs.promises.rm;
    const rmSpy = vi.spyOn(fs.promises, "rm").mockImplementation(async (...args) => {
      events.push(`fs.rm(${String(args[0])})`);
      return realRm.apply(fs.promises, args as Parameters<typeof realRm>);
    });

    await archiveSession(
      sessionManager,
      runnerRegistry,
      getBareCacheDir,
      sessionId,
      undefined,
      containerManager,
    );

    expect(sessionManager.isArchiving(sessionId)).toBe(false);
    expect(containerManager.destroy).toHaveBeenCalledWith(sessionId);
    const destroyIdx = events.indexOf(`destroy(${sessionId})`);
    const rmIdx = events.indexOf(`fs.rm(${workspaceDir})`);
    expect(destroyIdx).toBeGreaterThanOrEqual(0);
    expect(rmIdx).toBeGreaterThan(destroyIdx);

    rmSpy.mockRestore();
  });

  it("still archives when containerManager is omitted", async () => {
    const workspaceDir = path.join(tmpDir, "ws");
    const sessionId = makeSession(workspaceDir);

    await archiveSession(
      sessionManager,
      runnerRegistry,
      getBareCacheDir,
      sessionId,
    );

    expect(sessionManager.get(sessionId)?.archived).toBe(true);
    expect(fs.existsSync(workspaceDir)).toBe(false);
  });

  it("planning#194: reclaims the regenerable overlay/ sibling but preserves uploads/", async () => {
    const sessionRoot = path.join(tmpDir, "sess-archive");
    const workspaceDir = path.join(sessionRoot, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "marker"), "x");
    const overlayUpper = path.join(sessionRoot, "overlay", "deadbeef", "upper", "dep");
    fs.mkdirSync(path.dirname(overlayUpper), { recursive: true });
    fs.writeFileSync(overlayUpper, "install delta");
    const uploadFile = path.join(sessionRoot, "uploads", "photo.png");
    fs.mkdirSync(path.dirname(uploadFile), { recursive: true });
    fs.writeFileSync(uploadFile, "user upload");

    const sessionId = "sess-archive";
    sessionManager.track(sessionId, "Archive session", workspaceDir);
    sessionManager.setRemoteUrl(sessionId, remoteUrl);

    await archiveSession(
      sessionManager,
      runnerRegistry,
      getBareCacheDir,
      sessionId,
    );

    expect(sessionManager.get(sessionId)?.archived).toBe(true);
    expect(fs.existsSync(workspaceDir)).toBe(false);
    expect(fs.existsSync(path.join(sessionRoot, "overlay"))).toBe(false);
    expect(fs.existsSync(uploadFile)).toBe(true);
  });

  it("docs/262: keeps each plugin import's /plugin-state while reclaiming state/", async () => {
    const sessionRoot = path.join(tmpDir, "sess-plugin");
    const workspaceDir = path.join(sessionRoot, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    const sessionStateFile = path.join(sessionStateDir(sessionRoot), "marker");
    fs.mkdirSync(path.dirname(sessionStateFile), { recursive: true });
    fs.writeFileSync(sessionStateFile, "regenerable");
    const pluginStateFile = path.join(pluginStateDir(sessionRoot, "reqs"), "db.json");
    fs.mkdirSync(path.dirname(pluginStateFile), { recursive: true });
    fs.writeFileSync(pluginStateFile, "plugin state");

    const sessionId = "sess-plugin";
    sessionManager.track(sessionId, "Plugin session", workspaceDir);
    sessionManager.setRemoteUrl(sessionId, remoteUrl);

    await archiveSession(sessionManager, runnerRegistry, getBareCacheDir, sessionId);

    expect(fs.existsSync(workspaceDir)).toBe(false);
    expect(fs.existsSync(sessionStateFile)).toBe(false);
    expect(fs.readFileSync(pluginStateFile, "utf-8")).toBe("plugin state");
  });

  it("removes the session's durable logs (docs/192), even for a local-only session", async () => {
    const workspaceDir = path.join(tmpDir, "ws-local");
    fs.mkdirSync(workspaceDir, { recursive: true });
    const sessionId = "sess-local";
    sessionManager.track(sessionId, "Local session", workspaceDir);

    const removeSessionLogs = vi.fn();
    await archiveSession(
      sessionManager,
      runnerRegistry,
      getBareCacheDir,
      sessionId,
      undefined,
      undefined,
      removeSessionLogs,
    );

    expect(removeSessionLogs).toHaveBeenCalledWith(sessionId);
    expect(fs.existsSync(workspaceDir)).toBe(true);
  });

  it("cascades to child sessions when archiving a parent", async () => {
    const parentWs = path.join(tmpDir, "parent-ws");
    const parentId = makeSession(parentWs);
    const childWs = path.join(tmpDir, "child-ws");
    const grandchildWs = path.join(tmpDir, "grandchild-ws");
    fs.mkdirSync(childWs, { recursive: true });
    fs.mkdirSync(grandchildWs, { recursive: true });

    const childId = "child-1";
    sessionManager.track(childId, "Child", childWs);
    sessionManager.setRemoteUrl(childId, remoteUrl);
    sessionManager.setParentSession(childId, parentId);

    const grandchildId = "grandchild-1";
    sessionManager.track(grandchildId, "Grandchild", grandchildWs);
    sessionManager.setRemoteUrl(grandchildId, remoteUrl);
    sessionManager.setParentSession(grandchildId, childId);

    await archiveSession(
      sessionManager,
      runnerRegistry,
      getBareCacheDir,
      parentId,
    );

    expect(sessionManager.get(parentId)?.archived).toBe(true);
    expect(sessionManager.get(childId)?.archived).toBe(true);
    expect(sessionManager.get(grandchildId)?.archived).toBe(true);
    expect(fs.existsSync(parentWs)).toBe(false);
    expect(fs.existsSync(childWs)).toBe(false);
    expect(fs.existsSync(grandchildWs)).toBe(false);
  });

  it("does NOT cascade from an Ops session to its spawned fix sessions", async () => {
    const opsWs = path.join(tmpDir, "ops-ws");
    const opsId = makeSession(opsWs);
    sessionManager.setKind(opsId, "ops");

    const fixWs = path.join(tmpDir, "fix-ws");
    const grandchildWs = path.join(tmpDir, "fix-grandchild-ws");
    fs.mkdirSync(fixWs, { recursive: true });
    fs.mkdirSync(grandchildWs, { recursive: true });

    const fixId = "fix-1";
    sessionManager.track(fixId, "ShipIt fix", fixWs);
    sessionManager.setRemoteUrl(fixId, remoteUrl);
    sessionManager.setParentSession(fixId, opsId);

    const grandchildId = "fix-grandchild-1";
    sessionManager.track(grandchildId, "Fix grandchild", grandchildWs);
    sessionManager.setRemoteUrl(grandchildId, remoteUrl);
    sessionManager.setParentSession(grandchildId, fixId);

    await archiveSession(
      sessionManager,
      runnerRegistry,
      getBareCacheDir,
      opsId,
    );

    expect(sessionManager.get(opsId)?.archived).toBe(true);
    expect(sessionManager.get(fixId)?.archived).toBeFalsy();
    expect(sessionManager.get(grandchildId)?.archived).toBeFalsy();
    expect(fs.existsSync(fixWs)).toBe(true);
    expect(fs.existsSync(grandchildWs)).toBe(true);
    expect(sessionManager.get(fixId)?.parentSessionId).toBe(opsId);
  });

  it("still cascades from a non-Ops child OF an Ops session", async () => {
    const opsWs = path.join(tmpDir, "ops-ws2");
    const opsId = makeSession(opsWs);
    sessionManager.setKind(opsId, "ops");

    const fixWs = path.join(tmpDir, "fix-ws2");
    const grandchildWs = path.join(tmpDir, "fix-grandchild-ws2");
    fs.mkdirSync(fixWs, { recursive: true });
    fs.mkdirSync(grandchildWs, { recursive: true });

    const fixId = "fix-2";
    sessionManager.track(fixId, "ShipIt fix", fixWs);
    sessionManager.setRemoteUrl(fixId, remoteUrl);
    sessionManager.setParentSession(fixId, opsId);

    const grandchildId = "fix-grandchild-2";
    sessionManager.track(grandchildId, "Fix grandchild", grandchildWs);
    sessionManager.setRemoteUrl(grandchildId, remoteUrl);
    sessionManager.setParentSession(grandchildId, fixId);

    await archiveSession(
      sessionManager,
      runnerRegistry,
      getBareCacheDir,
      fixId,
    );

    expect(sessionManager.get(fixId)?.archived).toBe(true);
    expect(sessionManager.get(grandchildId)?.archived).toBe(true);
    expect(sessionManager.get(opsId)?.archived).toBeFalsy();
    expect(fs.existsSync(opsWs)).toBe(true);
  });

  it("archiving a child does not affect its parent", async () => {
    const parentWs = path.join(tmpDir, "parent-ws");
    const parentId = makeSession(parentWs);
    const childWs = path.join(tmpDir, "child-ws");
    fs.mkdirSync(childWs, { recursive: true });
    const childId = "child-only";
    sessionManager.track(childId, "Child", childWs);
    sessionManager.setRemoteUrl(childId, remoteUrl);
    sessionManager.setParentSession(childId, parentId);

    await archiveSession(
      sessionManager,
      runnerRegistry,
      getBareCacheDir,
      childId,
    );

    expect(sessionManager.get(childId)?.archived).toBe(true);
    expect(sessionManager.get(parentId)?.archived).toBeFalsy();
    expect(fs.existsSync(parentWs)).toBe(true);
  });

  it("stops the services of a session without a runner before unlinking the workspace dir", async () => {
    const workspaceDir = path.join(tmpDir, "ws");
    const sessionId = makeSession(workspaceDir);
    const order: string[] = [];

    await archiveSession(
      sessionManager, runnerRegistry, getBareCacheDir, sessionId,
      async () => { order.push("volumes"); },
      { destroy: async () => { order.push("destroy"); } },
      undefined, undefined,
      async (id) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push(`services(${id}) workspace=${fs.existsSync(workspaceDir)}`);
        throw new Error("docker socket gone");
      },
    );

    expect(order).toEqual(["destroy", `services(${sessionId}) workspace=true`, "volumes"]);
    expect(sessionManager.get(sessionId)?.archived).toBe(true);
    expect(fs.existsSync(workspaceDir)).toBe(false);
  });

  it("ends when Docker never answers", async () => {
    vi.useFakeTimers();
    try {
      const sessionId = makeSession(path.join(tmpDir, "ws"));
      const archived = archiveSession(
        sessionManager, runnerRegistry, getBareCacheDir, sessionId,
        undefined, undefined, undefined, undefined, () => new Promise(() => {}),
      );
      await vi.advanceTimersByTimeAsync(60_000);
      await archived;
      expect(sessionManager.get(sessionId)?.archived).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("disposes a runner that was started while the teardown waited", async () => {
    const sessionId = makeSession(path.join(tmpDir, "ws"));
    let late: { removeVolumesOnDispose: boolean } | undefined;
    const disposedLate: unknown[] = [];
    const registry = {
      get: () => late,
      dispose: () => { if (late) disposedLate.push({ ...late }); late = undefined; },
    } as unknown as SessionRunnerRegistry;
    const destroy = vi.fn(async () => {});

    await archiveSession(
      sessionManager, registry, getBareCacheDir, sessionId,
      undefined, { destroy }, undefined, undefined,
      async () => { late = { removeVolumesOnDispose: false }; },
    );

    expect(disposedLate).toEqual([{ removeVolumesOnDispose: true }]);
    expect(destroy).toHaveBeenCalledTimes(2);
  });

  it("leaves the services to the dispose hook when the session has a runner", async () => {
    const sessionId = makeSession(path.join(tmpDir, "ws"));
    const registry = { get: () => ({}), dispose: vi.fn() } as unknown as SessionRunnerRegistry;
    const stopServices = vi.fn(async () => {});

    await archiveSession(
      sessionManager, registry, getBareCacheDir, sessionId,
      undefined, undefined, undefined, undefined, stopServices,
    );

    expect(stopServices).not.toHaveBeenCalled();
  });

  it("does not abort archive if container destroy throws", async () => {
    const workspaceDir = path.join(tmpDir, "ws");
    const sessionId = makeSession(workspaceDir);

    const containerManager = {
      destroy: vi.fn(async () => {
        throw new Error("docker socket gone");
      }),
    };

    await archiveSession(
      sessionManager,
      runnerRegistry,
      getBareCacheDir,
      sessionId,
      undefined,
      containerManager,
    );

    expect(containerManager.destroy).toHaveBeenCalled();
    expect(sessionManager.get(sessionId)?.archived).toBe(true);
    expect(fs.existsSync(workspaceDir)).toBe(false);
  });

  it("archives a self-parented session without infinite recursion", async () => {
    const workspaceDir = path.join(tmpDir, "ws");
    const sessionId = makeSession(workspaceDir);
    sessionManager.setParentSession(sessionId, sessionId);

    const result = await archiveSession(
      sessionManager,
      runnerRegistry,
      getBareCacheDir,
      sessionId,
    );

    expect(sessionManager.get(sessionId)?.archived).toBe(true);
    expect(result.sessions).toBeDefined();
  });

  it("archives a two-session parent cycle without infinite recursion", async () => {
    const wsA = path.join(tmpDir, "ws-a");
    const wsB = path.join(tmpDir, "ws-b");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    sessionManager.track("sess-a", "A", wsA);
    sessionManager.setRemoteUrl("sess-a", remoteUrl);
    sessionManager.track("sess-b", "B", wsB);
    sessionManager.setRemoteUrl("sess-b", remoteUrl);
    sessionManager.setParentSession("sess-a", "sess-b");
    sessionManager.setParentSession("sess-b", "sess-a");

    await archiveSession(sessionManager, runnerRegistry, getBareCacheDir, "sess-a");

    expect(sessionManager.get("sess-a")?.archived).toBe(true);
    expect(sessionManager.get("sess-b")?.archived).toBe(true);
  });
});

describe("discardWarmSession", () => {
  it("disposes a runner that was started while the teardown waited", async () => {
    const sessionId = makeSession(path.join(tmpDir, "draft", "workspace"));
    let late: object | undefined;
    const dispose = vi.fn(() => { late = undefined; });
    const destroy = vi.fn(async () => {});

    await discardWarmSession({
      sessionManager,
      runnerRegistry: { get: () => late, dispose } as unknown as SessionRunnerRegistry,
      containerManager: { destroy },
      stopRetainedStack: async () => { late = {}; },
    }, sessionId);

    expect(late).toBeUndefined();
    expect(destroy).toHaveBeenCalledTimes(2);
  });

  it("waits for the services before it deletes the files and the record", async () => {
    const workspaceDir = path.join(tmpDir, "draft", "workspace");
    const sessionId = makeSession(workspaceDir);
    sessionManager.setWarm(sessionId, true);
    const order: string[] = [];
    const runner = { removeVolumesOnDispose: false };
    const dispose = vi.fn(() => { order.push(`runner volumes=${runner.removeVolumesOnDispose}`); });

    await discardWarmSession({
      sessionManager,
      runnerRegistry: { get: () => runner, dispose } as unknown as SessionRunnerRegistry,
      containerManager: { destroy: async () => { order.push("destroy"); throw new Error("no docker"); } },
      stopRetainedStack: async (id) => {
        order.push("stop began");
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push(`services workspace=${fs.existsSync(workspaceDir)} blocked=${sessionManager.isArchiving(id)}`);
        throw new Error("docker socket gone");
      },
      pruneSessionVolumes: async () => { order.push("volumes"); },
    }, sessionId);

    expect(order).toEqual(["runner volumes=true", "stop began", "destroy", "services workspace=true blocked=true", "volumes"]);
    expect(fs.existsSync(workspaceDir)).toBe(false);
    expect(sessionManager.get(sessionId)).toBeUndefined();
    expect(dispose).toHaveBeenCalledWith(sessionId, { force: true });
  });
});
