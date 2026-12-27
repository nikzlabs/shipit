import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import {
  handleContainerExited,
  createMissingContainerReconciler,
  setupContainerHealthMonitoring,
  WEDGE_PROBE_FAILURES,
  WORKER_UNREACHABLE_MS,
} from "../app-lifecycle.js";
import { SchedulingHealth } from "../scheduling-health.js";

const RECONCILE_PASS_MS = 30_000;
import { startHealthMonitor, createHealthMonitorState, type HealthDeps } from "../container-health.js";
import { createOomCircuitBreaker } from "../oom-circuit-breaker.js";
import { createSessionLoopDetector } from "../loop-detector.js";
import type { SessionContainerManager, SessionContainer } from "../session-container.js";
import type { SessionRunnerRegistry, SessionRunnerInterface, ChatMessageGroup } from "../session-runner.js";
import type { ChatHistoryManager, PersistedMessage } from "../chat-history.js";
import type { WsServerMessage, LogSource } from "../../shared/types.js";

interface FakeRunner {
  runner: SessionRunnerInterface;
  emitted: WsServerMessage[];
  disposeCalls: { force?: boolean }[];
  setChatMessageGroups: (groups: ChatMessageGroup[]) => void;
  setRunning: (running: boolean) => void;
}

function makeFakeRunner(sessionId: string, workerStreamDownSince = 0): FakeRunner {
  const emitted: WsServerMessage[] = [];
  const disposeCalls: { force?: boolean }[] = [];
  const runner = Object.assign(new EventEmitter(), {
    sessionId,
    sessionDir: "/tmp/x",
    workspaceDir: "/tmp/x",
    running: false,
    queueLength: 0,
    viewerCount: 0,
    lastSseEventAt: 0,
    workerStreamDownSince,
    disposed: false,
    wasInterrupted: false,
    chatMessageGroups: [] as ChatMessageGroup[],
    steeredMessages: [],
    recordedCards: [],
    emitMessage: (msg: WsServerMessage) => { emitted.push(msg); },
    getAgent: () => null,
    setAgent: () => undefined,
    getTurnEventBuffer: () => [],
    attachViewer: () => undefined,
    detachViewer: () => undefined,
    buildPreviewStatus: () => ({ type: "preview_status", running: false } as WsServerMessage),
    dispose: (opts?: { force?: boolean }) => { disposeCalls.push(opts ?? {}); },
  }) as unknown as SessionRunnerInterface & { chatMessageGroups: ChatMessageGroup[] };
  const setChatMessageGroups = (g: ChatMessageGroup[]): void => { runner.chatMessageGroups = g; };
  const setRunning = (running: boolean): void => { runner.running = running; };
  return { runner, emitted, disposeCalls, setChatMessageGroups, setRunning };
}

interface FakeChatHistoryCalls {
  replaceInProgress: { sessionId: string; messages: PersistedMessage[] }[];
  finalizeInProgress: string[];
  append: { sessionId: string; message: PersistedMessage }[];
}

function makeFakeChatHistoryManager(): { manager: ChatHistoryManager; calls: FakeChatHistoryCalls } {
  const calls: FakeChatHistoryCalls = {
    replaceInProgress: [],
    finalizeInProgress: [],
    append: [],
  };
  const manager = {
    replaceInProgress: (sessionId: string, messages: PersistedMessage[]) => {
      calls.replaceInProgress.push({ sessionId, messages });
    },
    finalizeInProgress: (sessionId: string) => {
      calls.finalizeInProgress.push(sessionId);
    },
    append: (sessionId: string, message: PersistedMessage) => {
      calls.append.push({ sessionId, message });
      return 0;
    },
  } as unknown as ChatHistoryManager;
  return { manager, calls };
}

function makeFakeRegistry(entries: Map<string, SessionRunnerInterface>): SessionRunnerRegistry {
  return {
    get: (sid: string) => entries.get(sid),
    ids: () => [...entries.keys()],
    dispose: (sid: string, opts?: { force?: boolean }) => {
      entries.get(sid)?.dispose(opts);
    },
  } as unknown as SessionRunnerRegistry;
}

function makeFakeContainerManager(
  containers: Map<string, Partial<SessionContainer>>,
  standby: Set<string>,
  adopt?: { impl: (sid: string) => Promise<boolean>; calls: string[] },
  liveness?: { impl: (sid: string) => Promise<boolean | undefined>; calls: string[] },
): SessionContainerManager {
  const gone: string[] = [];
  return {
    get: (sid: string) => containers.get(sid) as SessionContainer | undefined,
    isStandby: (sid: string) => standby.has(sid),
    adoptRunningContainer: adopt
      ? async (sid: string) => { adopt.calls.push(sid); return adopt.impl(sid); }
      : async () => false,
    isTrackedContainerRunning: liveness
      ? async (sid: string) => { liveness.calls.push(sid); return liveness.impl(sid); }
      : async () => true,
    markContainerGone: async (sid: string, expectedId: string) => {
      const sc = containers.get(sid);
      if (sc?.id !== expectedId) return false;
      gone.push(sid);
      containers.delete(sid);
      return true;
    },
    _gone: gone,
  } as unknown as SessionContainerManager;
}

describe("handleContainerExited (container_exited breadcrumb)", () => {
  it("writes a server log entry to the per-session ring", () => {
    const { runner } = makeFakeRunner("sess-1");
    const registry = makeFakeRegistry(new Map([["sess-1", runner]]));
    const calls: { sid: string; source: LogSource; text: string }[] = [];

    handleContainerExited(
      "sess-1",
      137,
      "OOMKilled",
      registry,
      (sid, source, text) => calls.push({ sid, source, text }),
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      sid: "sess-1",
      source: "server",
      text: expect.stringContaining("OOMKilled") as string,
    });
  });

  it("does not assume exit 137 is OOMKilled when no explicit error string is given", () => {
    const { runner } = makeFakeRunner("sess-1");
    const registry = makeFakeRegistry(new Map([["sess-1", runner]]));
    const calls: { sid: string; source: LogSource; text: string }[] = [];

    handleContainerExited(
      "sess-1",
      137,
      undefined,
      registry,
      (sid, source, text) => calls.push({ sid, source, text }),
    );

    expect(calls[0]?.text).toContain("exit 137");
    expect(calls[0]?.text).not.toContain("OOMKilled");
  });

  it("says that a clean exit 0 came from outside ShipIt, in the log, the transcript and the status (planning#222)", () => {
    const { runner, emitted } = makeFakeRunner("sess-1");
    const registry = makeFakeRegistry(new Map([["sess-1", runner]]));
    const calls: { sid: string; source: LogSource; text: string }[] = [];
    const history = makeFakeChatHistoryManager();

    handleContainerExited(
      "sess-1", 0, undefined, registry, (sid, source, text) => calls.push({ sid, source, text }), history.manager,
    );

    const outside = "(exit 0): it was stopped from outside ShipIt, for example by a host or Docker restart";
    expect(calls[0]?.text).toContain(outside);
    expect(history.calls.append.find((c) => c.message.notice)?.message.text).toContain(outside);
    expect(emitted.find((m) => m.type === "session_status")).toMatchObject({
      error: expect.stringContaining(outside) as string,
    });
  });

  it("keeps the exit code beside the out-of-memory reason", () => {
    const registry = makeFakeRegistry(new Map());
    const calls: { sid: string; source: LogSource; text: string }[] = [];

    handleContainerExited("sess-1", 137, "Out of memory", registry, (sid, source, text) => calls.push({ sid, source, text }));

    expect(calls[0]?.text).toBe("Session container exited unexpectedly: Out of memory (exit 137).");
  });

  it("writes the exit code to the orchestrator's own log", () => {
    const registry = makeFakeRegistry(new Map());
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      handleContainerExited("sess-1", 0, undefined, registry);
      handleContainerExited("sess-2", 143, undefined, registry);
      expect(logged.mock.calls.map((c) => String(c[0]))).toEqual([
        expect.stringContaining("Session sess-1 container exited (exit 0): it was stopped from outside ShipIt"),
        "[container] Session sess-2 container exited (exit 143)",
      ]);
    } finally {
      logged.mockRestore();
    }
  });

  it("emits session_status to the runner and force-disposes", () => {
    const { runner, emitted, disposeCalls } = makeFakeRunner("sess-2");
    const registry = makeFakeRegistry(new Map([["sess-2", runner]]));

    handleContainerExited("sess-2", 1, "crash", registry);

    const status = emitted.find((m) => m.type === "session_status");
    expect(status).toMatchObject({
      type: "session_status",
      sessionId: "sess-2",
      running: false,
      error: expect.stringContaining("crash") as string,
    });
    expect(disposeCalls).toHaveLength(1);
    expect(disposeCalls[0]).toEqual({ force: true });
  });

  it("works when broadcastLog is not wired (defensive)", () => {
    const { runner, disposeCalls } = makeFakeRunner("sess-3");
    const registry = makeFakeRegistry(new Map([["sess-3", runner]]));

    expect(() => handleContainerExited("sess-3", 0, undefined, registry)).not.toThrow();
    expect(disposeCalls).toHaveLength(1);
  });

  it("writes the log ring entry even when the runner is already gone", () => {
    const registry = makeFakeRegistry(new Map());
    const calls: { sid: string; source: LogSource; text: string }[] = [];

    handleContainerExited(
      "sess-missing",
      137,
      "OOMKilled",
      registry,
      (sid, source, text) => calls.push({ sid, source, text }),
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.sid).toBe("sess-missing");
  });

  describe("partial-turn preservation (OOM mid-turn)", () => {
    it("finalizes in-flight chatMessageGroups before disposing the runner", () => {
      const { runner, setChatMessageGroups, setRunning } = makeFakeRunner("sess-oom");
      const registry = makeFakeRegistry(new Map([["sess-oom", runner]]));
      const { manager, calls } = makeFakeChatHistoryManager();

      setRunning(true);
      setChatMessageGroups([
        {
          text: "I'll start by reading the file.",
          toolUse: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/foo" } }],
          toolResults: [{ toolUseId: "t1", content: "file contents" }],
        },
        { text: "Now let me edit it.", toolUse: [] },
      ]);

      handleContainerExited("sess-oom", 137, "OOMKilled", registry, undefined, manager);

      expect(calls.replaceInProgress).toHaveLength(1);
      expect(calls.replaceInProgress[0]?.sessionId).toBe("sess-oom");
      expect(calls.replaceInProgress[0]?.messages).toHaveLength(2);
      expect(calls.replaceInProgress[0]?.messages[0]).toMatchObject({
        role: "assistant",
        text: "I'll start by reading the file.",
      });
      expect(calls.finalizeInProgress).toEqual(["sess-oom"]);
      expect(calls.append).toHaveLength(1);
      expect(calls.append[0]?.message).toMatchObject({
        role: "assistant",
        notice: true,
        noticeLevel: "warn",
      });
      expect(calls.append[0]?.message.text).toContain("OOMKilled");
    });

    it("running runner still finalizes when there are no in-memory groups (preserves orphaned in_progress rows)", () => {
      const { runner, setRunning } = makeFakeRunner("sess-oom2");
      const registry = makeFakeRegistry(new Map([["sess-oom2", runner]]));
      const { manager, calls } = makeFakeChatHistoryManager();

      setRunning(true);
      handleContainerExited("sess-oom2", 137, undefined, registry, undefined, manager);

      expect(calls.replaceInProgress).toEqual([]);
      expect(calls.finalizeInProgress).toEqual(["sess-oom2"]);
      expect(calls.append).toHaveLength(1);
    });

    it("idle runner with stale chatMessageGroups does not overwrite DB in-progress rows", () => {
      const { runner, setChatMessageGroups } = makeFakeRunner("sess-idle-stale");
      const registry = makeFakeRegistry(new Map([["sess-idle-stale", runner]]));
      const { manager, calls } = makeFakeChatHistoryManager();

      setChatMessageGroups([
        { text: "This is the already-finalized previous assistant response.", toolUse: [] },
      ]);

      handleContainerExited("sess-idle-stale", 137, undefined, registry, undefined, manager);

      expect(calls.replaceInProgress).toHaveLength(0);
      expect(calls.finalizeInProgress).toEqual(["sess-idle-stale"]);
      expect(calls.append).toHaveLength(1);
      expect(calls.append[0]?.message.text).toContain("exit 137");
    });

    it("idle runner with no groups still finalizes orphaned in_progress rows", () => {
      const { runner } = makeFakeRunner("sess-idle-empty");
      const registry = makeFakeRegistry(new Map([["sess-idle-empty", runner]]));
      const { manager, calls } = makeFakeChatHistoryManager();

      handleContainerExited("sess-idle-empty", 1, undefined, registry, undefined, manager);

      expect(calls.replaceInProgress).toHaveLength(0);
      expect(calls.finalizeInProgress).toEqual(["sess-idle-empty"]);
      expect(calls.append).toHaveLength(1);
    });

    it("skips groups with no text and no tool use (empty placeholders)", () => {
      const { runner, setChatMessageGroups, setRunning } = makeFakeRunner("sess-oom3");
      const registry = makeFakeRegistry(new Map([["sess-oom3", runner]]));
      const { manager, calls } = makeFakeChatHistoryManager();

      setRunning(true);
      setChatMessageGroups([
        { text: "", toolUse: [] },
        { text: "Real content", toolUse: [] },
        { text: "", toolUse: [] },
      ]);

      handleContainerExited("sess-oom3", 137, "OOMKilled", registry, undefined, manager);

      expect(calls.replaceInProgress[0]?.messages).toHaveLength(1);
      expect(calls.replaceInProgress[0]?.messages[0]?.text).toBe("Real content");
    });

    it("still force-disposes the runner if chat-history persistence throws", () => {
      const { runner, disposeCalls, setChatMessageGroups, setRunning } = makeFakeRunner("sess-oom4");
      const registry = makeFakeRegistry(new Map([["sess-oom4", runner]]));
      setRunning(true);
      setChatMessageGroups([{ text: "partial", toolUse: [] }]);
      const manager = {
        replaceInProgress: () => { throw new Error("db write failed"); },
        finalizeInProgress: () => undefined,
        append: () => 0,
      } as unknown as ChatHistoryManager;

      handleContainerExited("sess-oom4", 137, "OOMKilled", registry, undefined, manager);

      expect(disposeCalls).toEqual([{ force: true }]);
    });

    // docs/193 — the dead worker cannot deny its own requests.
    it("denies a permission card the dead worker left pending, keeps it denied in the saved turn, and clears attention", () => {
      const { runner, emitted, setRunning } = makeFakeRunner("sess-perm");
      const registry = makeFakeRegistry(new Map([["sess-perm", runner]]));
      const { manager, calls } = makeFakeChatHistoryManager();
      const sseBroadcast = vi.fn();
      setRunning(true);
      Object.assign(runner, {
        awaitingPermissionIds: new Set(["perm_1"]),
        recordedCards: [{
          afterGroupIndex: 0,
          message: { role: "assistant", text: "", permissionPrompt: { requestId: "perm_1", phase: "pending", toolName: "Bash" } },
        }],
      });

      handleContainerExited("sess-perm", 137, "OOMKilled", registry, undefined, manager, sseBroadcast);

      expect(emitted).toContainEqual({ type: "permission_resolved", sessionId: "sess-perm", requestId: "perm_1", phase: "denied" });
      expect(sseBroadcast).toHaveBeenCalledWith("session_attention", { sessionId: "sess-perm", awaitingPermission: false });
      const saved = calls.replaceInProgress.at(-1)?.messages.find((m) => m.permissionPrompt?.requestId === "perm_1");
      expect(saved?.permissionPrompt?.phase).toBe("denied");
      expect(calls.finalizeInProgress).toEqual(["sess-perm"]);
    });

    it("does nothing to chat history when no chatHistoryManager is passed (back-compat)", () => {
      const { runner, disposeCalls, setChatMessageGroups } = makeFakeRunner("sess-oom5");
      const registry = makeFakeRegistry(new Map([["sess-oom5", runner]]));
      setChatMessageGroups([{ text: "partial", toolUse: [] }]);

      expect(() =>
        handleContainerExited("sess-oom5", 137, "OOMKilled", registry),
      ).not.toThrow();
      expect(disposeCalls).toEqual([{ force: true }]);
    });
  });
});

type ReconcilerDeps = Parameters<typeof createMissingContainerReconciler>[0];

function setupReconciler(
  sessionId: string,
  { downSince, containers = new Map(), standby = new Set(), adopt, alive = async () => true, ...deps }: {
    downSince?: number;
    containers?: Map<string, Partial<SessionContainer>>;
    standby?: Set<string>;
    adopt?: () => Promise<boolean>;
    alive?: () => Promise<boolean | undefined>;
  } & Partial<ReconcilerDeps> = {},
) {
  const fake = makeFakeRunner(sessionId, downSince);
  const adoptCalls: string[] = [];
  const livenessCalls: string[] = [];
  const containerManager = makeFakeContainerManager(
    containers,
    standby,
    adopt && { impl: adopt, calls: adoptCalls },
    { impl: alive, calls: livenessCalls },
  );
  const logs: { sid: string; source: LogSource; text: string }[] = [];
  const reconcile = createMissingContainerReconciler({
    containerManager,
    runnerRegistry: makeFakeRegistry(new Map([[sessionId, fake.runner]])),
    broadcastLog: (sid, source, text) => logs.push({ sid, source, text }),
    // Presence enables adoption; the stub does not call the resolver.
    ...(adopt ? { sessionInfoResolver: (sid: string) => ({ workspaceDir: `/ws/${sid}`, dockerAccess: false }) } : {}),
    ...deps,
  });
  return { ...fake, containerManager, adoptCalls, livenessCalls, logs, reconcile };
}

describe("createMissingContainerReconciler (orphan-runner detector)", () => {
  it("force-disposes a runner whose container has vanished and writes a log entry", async () => {
    const { emitted, disposeCalls, logs, reconcile } = setupReconciler("sess-orphan");
    await reconcile();

    expect(disposeCalls).toEqual([{ force: true }]);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.sid).toBe("sess-orphan");
    expect(logs[0]?.text).toMatch(/container is gone/i);
    expect(emitted.find((m) => m.type === "session_status")).toBeDefined();
  });

  it("leaves healthy runners alone when their container is present", async () => {
    const { disposeCalls, logs, reconcile } = setupReconciler("sess-ok", {
      containers: new Map([["sess-ok", { id: "c1", sessionId: "sess-ok" }]]),
    });
    await reconcile();

    expect(disposeCalls).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("skips standby sessions (warm pool transient race)", async () => {
    const { disposeCalls, reconcile } = setupReconciler("sess-warm", { standby: new Set(["sess-warm"]) });
    await reconcile();

    expect(disposeCalls).toEqual([]);
  });

  it("handles multiple runners — orphans go, healthy stay", async () => {
    const a = makeFakeRunner("sess-a");
    const b = makeFakeRunner("sess-b");
    const c = makeFakeRunner("sess-c");
    const registry = makeFakeRegistry(new Map([
      ["sess-a", a.runner],
      ["sess-b", b.runner],
      ["sess-c", c.runner],
    ]));
    const containerManager = makeFakeContainerManager(
      new Map([["sess-b", { id: "c-b", sessionId: "sess-b" } as Partial<SessionContainer>]]),
      new Set(),
    );
    const logged: string[] = [];

    const reconcile = createMissingContainerReconciler({
      containerManager,
      runnerRegistry: registry,
      broadcastLog: (sid) => logged.push(sid),
    });
    await reconcile();

    expect(a.disposeCalls).toEqual([{ force: true }]);
    expect(b.disposeCalls).toEqual([]);
    expect(c.disposeCalls).toEqual([{ force: true }]);
    expect(logged.sort()).toEqual(["sess-a", "sess-c"]);
  });

  it("is a no-op when no containerManager is wired (local mode)", async () => {
    const { disposeCalls, reconcile } = setupReconciler("sess-x", { containerManager: null });
    await reconcile();

    expect(disposeCalls).toEqual([]);
  });

  it("re-adopts a live untracked container and does NOT dispose the runner", async () => {
    const { emitted, disposeCalls, adoptCalls, logs, reconcile } = setupReconciler("sess-adopt", { adopt: async () => true });
    await reconcile();

    expect(adoptCalls).toEqual(["sess-adopt"]);
    expect(disposeCalls).toEqual([]);
    expect(emitted.find((m) => m.type === "session_status")).toBeUndefined();
    expect(logs).toHaveLength(1);
    expect(logs[0]?.text).toMatch(/recovered/i);
  });

  it("force-disposes the runner when adoption fails (no live container found)", async () => {
    const { disposeCalls, adoptCalls, reconcile } = setupReconciler("sess-gone", { adopt: async () => false });
    await reconcile();

    expect(adoptCalls).toEqual(["sess-gone"]);
    expect(disposeCalls).toEqual([{ force: true }]);
  });

  it("still force-disposes when adoptRunningContainer throws (Docker error)", async () => {
    const { disposeCalls, adoptCalls, reconcile } = setupReconciler("sess-throw", {
      adopt: async () => { throw new Error("docker daemon unreachable"); },
    });
    await reconcile();

    expect(adoptCalls).toEqual(["sess-throw"]);
    expect(disposeCalls).toEqual([{ force: true }]);
  });

  const TRACKED = new Map([["sess-e", { id: "c-e", sessionId: "sess-e", workerUrl: "http://10.0.0.1:9100" } as Partial<SessionContainer>]]);

  const DOWN_LONG_AGO = (): number => Date.now() - 5 * 60_000;
  const DOWN_RECENTLY = (): number => Date.now() - 5_000;

  it("declares a tracked-but-dead container gone once the worker stops answering", async () => {
    const { emitted, disposeCalls, containerManager, livenessCalls, logs, reconcile } = setupReconciler("sess-e", {
      downSince: DOWN_LONG_AGO(),
      containers: new Map(TRACKED),
      alive: async () => false,
    });
    await reconcile();

    expect(livenessCalls).toEqual(["sess-e"]);
    expect(disposeCalls).toEqual([{ force: true }]);
    expect(logs[0]?.text).toMatch(/container is gone/i);
    expect(emitted.find((m) => m.type === "session_status")).toBeDefined();
    expect((containerManager as unknown as { _gone: string[] })._gone).toEqual(["sess-e"]);
  });

  it("does not probe Docker while the worker's stream is healthy", async () => {
    const { disposeCalls, livenessCalls, reconcile } = setupReconciler("sess-e", {
      downSince: 0,
      containers: new Map(TRACKED),
      alive: async () => false,
    });
    await reconcile();

    expect(livenessCalls).toEqual([]);
    expect(disposeCalls).toEqual([]);
  });

  it("leaves a slow-to-reconnect worker alone below the time threshold", async () => {
    const { disposeCalls, livenessCalls, reconcile } = setupReconciler("sess-e", {
      downSince: DOWN_RECENTLY(),
      containers: new Map(TRACKED),
      alive: async () => false,
    });
    await reconcile();

    expect(livenessCalls).toEqual([]);
    expect(disposeCalls).toEqual([]);
  });

  it("keeps a session whose container is running and whose worker answers", async () => {
    const probed: string[] = [];
    const { disposeCalls, livenessCalls, reconcile } = setupReconciler("sess-e", {
      downSince: DOWN_LONG_AGO(),
      containers: new Map(TRACKED),
      alive: async () => true,
      workerResponds: async (url) => { probed.push(url); return true; },
    });
    await reconcile();

    expect(livenessCalls).toEqual(["sess-e"]);
    expect(probed).toEqual(["http://10.0.0.1:9100"]);
    expect(disposeCalls).toEqual([]);
  });

  it("reports a live container whose worker never answers, without forgetting it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let now = Date.now();
    let probes = 0;
    const { disposeCalls, emitted, containerManager, logs, reconcile } = setupReconciler("sess-e", {
      downSince: now - 5 * 60_000,
      containers: new Map(TRACKED),
      alive: async () => true,
      workerResponds: async () => { probes++; return false; },
      schedulingHealth: new SchedulingHealth(() => now),
      now: () => now,
    });
    for (let pass = 1; pass < WEDGE_PROBE_FAILURES; pass++) {
      await reconcile();
      expect(disposeCalls).toEqual([]);
      now += RECONCILE_PASS_MS;
    }
    await reconcile();

    expect(probes).toBe(WEDGE_PROBE_FAILURES);
    expect(disposeCalls).toEqual([{ force: true }]);
    expect(emitted.find((m) => m.type === "session_status")).toBeDefined();
    expect(logs[0]?.text).toMatch(/stopped responding/i);
    expect(logs[0]?.text).toMatch(/restart/i);
    expect((containerManager as unknown as { _gone: string[] })._gone).toEqual([]);
  });

  it("does not carry probe failures over to a replacement container", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let now = Date.now();
    const containers = new Map(TRACKED);
    const { disposeCalls, reconcile } = setupReconciler("sess-e", {
      downSince: now - 5 * 60_000,
      containers,
      workerResponds: async () => false,
      schedulingHealth: new SchedulingHealth(() => now),
      now: () => now,
    });
    for (let pass = 1; pass < WEDGE_PROBE_FAILURES; pass++) {
      await reconcile();
      now += RECONCILE_PASS_MS;
    }
    containers.set("sess-e", { id: "c-e2", sessionId: "sess-e", workerUrl: "http://10.0.0.2:9100" });
    await reconcile();
    expect(disposeCalls).toEqual([]);
  });

  it("does not blame a healthy worker for an orchestrator stall longer than the threshold", async () => {
    let now = Date.now();
    const downSince = now - (WORKER_UNREACHABLE_MS + 30_000);
    const health = new SchedulingHealth(() => now);
    // Our main thread was stalled for the whole time the stream looked down.
    health.recordLost(downSince - 1_000, now - 500);
    let probes = 0;
    const { disposeCalls, reconcile } = setupReconciler("sess-e", {
      downSince,
      containers: new Map(TRACKED),
      alive: async () => true,
      // While stalled, a probe to a healthy worker times out on our side.
      workerResponds: async () => { probes++; return false; },
      schedulingHealth: health,
      now: () => now,
    });
    for (let pass = 0; pass < 6; pass++) {
      await reconcile();
      now += 10_000;
    }
    expect(probes).toBe(0);
    expect(disposeCalls).toEqual([]);
  });

  it("does not probe during the recovery grace after a stall, even past the threshold", async () => {
    const now = Date.now();
    const health = new SchedulingHealth(() => now);
    health.recordLost(now - 60_000, now - 5_000);
    let probes = 0;
    const { disposeCalls, reconcile } = setupReconciler("sess-e", {
      downSince: now - 5 * 60_000,
      containers: new Map(TRACKED),
      workerResponds: async () => { probes++; return false; },
      schedulingHealth: health,
      now: () => now,
    });
    await reconcile();
    expect(probes).toBe(0);
    expect(disposeCalls).toEqual([]);
  });

  it("still disposes a dead worker once the orchestrator has recovered", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let now = Date.now();
    const downSince = now - 10 * 60_000;
    const health = new SchedulingHealth(() => now);
    // An earlier stall, long over: it shortens the counted downtime but cannot hide a dead worker.
    health.recordLost(downSince + 10_000, downSince + 70_000);
    const { disposeCalls, reconcile } = setupReconciler("sess-e", {
      downSince,
      containers: new Map(TRACKED),
      workerResponds: async () => false,
      schedulingHealth: health,
      now: () => now,
    });
    for (let pass = 0; pass < WEDGE_PROBE_FAILURES; pass++) {
      await reconcile();
      now += RECONCILE_PASS_MS;
    }
    expect(disposeCalls).toEqual([{ force: true }]);
  });

  it("never declares a session dead when Docker cannot answer", async () => {
    const { disposeCalls, reconcile } = setupReconciler("sess-e", {
      downSince: DOWN_LONG_AGO(),
      containers: new Map(TRACKED),
      alive: async () => undefined,
    });
    await reconcile();

    expect(disposeCalls).toEqual([]);
  });

  it("never probes a runner whose container is still being created", async () => {
    const { runner, disposeCalls, livenessCalls, reconcile } = setupReconciler("sess-e", {
      downSince: DOWN_LONG_AGO(),
      containers: new Map(TRACKED),
      alive: async () => false,
    });
    (runner as unknown as { awaitingContainer: boolean }).awaitingContainer = true;
    await reconcile();

    expect(livenessCalls).toEqual([]);
    expect(disposeCalls).toEqual([]);
  });

  it("does not try to adopt a container it has just proved is not running", async () => {
    const { disposeCalls, adoptCalls, reconcile } = setupReconciler("sess-e", {
      downSince: DOWN_LONG_AGO(),
      containers: new Map(TRACKED),
      adopt: async () => true,
      alive: async () => false,
    });
    await reconcile();

    expect(adoptCalls).toEqual([]);
    expect(disposeCalls).toEqual([{ force: true }]);
  });

  it("ignores a probe answer about a container that has since been replaced", async () => {
    const containers = new Map(TRACKED);
    const { disposeCalls, reconcile } = setupReconciler("sess-e", {
      downSince: DOWN_LONG_AGO(),
      containers,
      alive: async () => {
        containers.set("sess-e", { id: "c-e2", sessionId: "sess-e" });
        return false;
      },
    });
    await reconcile();

    expect(disposeCalls).toEqual([]);
    expect(containers.get("sess-e")?.id).toBe("c-e2");
  });

  it("preserves an interrupted turn and appends a visible notice", async () => {
    const { manager, calls } = makeFakeChatHistoryManager();
    const { emitted, setRunning, setChatMessageGroups, reconcile } = setupReconciler("sess-e", {
      downSince: DOWN_LONG_AGO(),
      containers: new Map(TRACKED),
      alive: async () => false,
      chatHistoryManager: manager,
    });
    setRunning(true);
    setChatMessageGroups([{ text: "half a turn", toolUse: [] }]);
    await reconcile();

    expect(calls.replaceInProgress[0]?.messages[0]?.text).toBe("half a turn");
    expect(calls.finalizeInProgress).toEqual(["sess-e"]);
    expect(calls.append[0]?.message.text).toMatch(/container is gone/i);
    expect(calls.append[0]?.message.notice).toBe(true);
    expect(emitted.find((m) => m.type === "system_notice")).toBeDefined();
  });

  it("still force-disposes when the chat-history write throws", async () => {
    const failing = {
      replaceInProgress: () => { throw new Error("db write failed"); },
      finalizeInProgress: () => undefined,
      append: () => 0,
    } as unknown as ChatHistoryManager;
    const { disposeCalls, setRunning, reconcile } = setupReconciler("sess-e", {
      downSince: DOWN_LONG_AGO(),
      containers: new Map(TRACKED),
      alive: async () => false,
      chatHistoryManager: failing,
    });
    setRunning(true);
    await reconcile();

    expect(disposeCalls).toEqual([{ force: true }]);
  });
});

function makeManagerEmitter(): SessionContainerManager {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    getAll: () => [],
    get: () => undefined,
    isStandby: () => false,
  }) as unknown as SessionContainerManager;
}

describe("setupContainerHealthMonitoring → oomBreaker integration", () => {
  function setup(sessionId = "sess-1") {
    const manager = makeManagerEmitter();
    const fake = makeFakeRunner(sessionId);
    const registry = makeFakeRegistry(new Map([[sessionId, fake.runner]]));
    const logs: { sid: string; source: LogSource; text: string }[] = [];
    const breaker = createOomCircuitBreaker({ windowMs: 60_000, threshold: 3 });
    const loopDetector = createSessionLoopDetector({ threshold: 3, windowMs: 60_000 });
    setupContainerHealthMonitoring(
      manager,
      registry,
      (sid, source, text) => logs.push({ sid, source, text }),
      loopDetector,
      breaker,
    );
    return { manager, fake, breaker, loopDetector, logs, sessionId };
  }

  it("counts exit code 137 as OOM even when error is undefined (die-before-oom case)", () => {
    const { manager, breaker, sessionId } = setup();
    manager.emit("container_exited", sessionId, 137, undefined);
    expect(breaker.getState(sessionId).countInWindow).toBe(1);
  });

  it("counts an explicit error='Out of memory' as OOM (oom-first case)", () => {
    const { manager, breaker, sessionId } = setup();
    manager.emit("container_exited", sessionId, 137, "Out of memory");
    expect(breaker.getState(sessionId).countInWindow).toBe(1);
  });

  it("ignores non-OOM exits (exit 0 / exit 1, no OOM marker)", () => {
    const { manager, breaker, sessionId } = setup();
    manager.emit("container_exited", sessionId, 0, undefined);
    manager.emit("container_exited", sessionId, 1, "crash");
    expect(breaker.getState(sessionId).countInWindow).toBe(0);
  });

  it("trips after 3 mixed OOM signals (1 explicit + 2 die-only with exit 137)", () => {
    const { manager, fake, breaker, logs, sessionId } = setup();
    manager.emit("container_exited", sessionId, 137, "Out of memory");
    manager.emit("container_exited", sessionId, 137, undefined);
    manager.emit("container_exited", sessionId, 137, undefined);
    expect(breaker.isTripped(sessionId)).toBe(true);
    expect(breaker.getState(sessionId).countInWindow).toBe(3);
    expect(fake.emitted.some((m) => m.type === "session_memory_exhausted")).toBe(true);
    expect(logs.some((l) => l.text.includes("Session disabled"))).toBe(true);
  });

  it("force-trips the breaker when the loop detector fires (Fix B)", () => {
    const { manager, fake, breaker, logs, sessionId } = setup();
    manager.emit("container_started", sessionId);
    manager.emit("container_started", sessionId);
    manager.emit("container_started", sessionId);
    expect(breaker.isTripped(sessionId)).toBe(true);
    expect(fake.emitted.some((m) => m.type === "session_memory_exhausted")).toBe(true);
    expect(logs.some((l) => l.text.includes("LOOP DETECTED"))).toBe(true);
    expect(logs.some((l) => l.text.includes("Session disabled"))).toBe(true);
  });

  it("does not report a compose service exit 137 as OOM when the event says oom: false", () => {
    const { manager, fake, logs, sessionId } = setup();
    manager.emit("service_exited", sessionId, {
      serviceName: "dev", containerId: "c1", exitCode: 137, oom: false,
    });

    const serviceLogs = logs.filter((l) => l.text.includes("dev"));
    expect(serviceLogs).toHaveLength(1);
    expect(serviceLogs[0]?.text).toContain("exited with code 137");
    expect(serviceLogs[0]?.text).not.toContain("OOM");
    expect(serviceLogs[0]?.text).not.toContain("memory");
    expect(fake.emitted.map((m) => m.type)).toEqual(["log_append"]);
  });

  it("still reports a confirmed compose service OOM as one", () => {
    const { manager, fake, logs, sessionId } = setup();
    manager.emit("service_exited", sessionId, {
      serviceName: "dev", containerId: "c1", exitCode: 137, oom: true,
    });

    const serviceLogs = logs.filter((l) => l.text.includes("dev"));
    expect(serviceLogs[0]?.text).toContain("OOM-killed");
    expect(serviceLogs[0]?.text).toContain("Increase memory limits");
    // The Logs line is the whole report to viewers; the service row carries the OOM state itself.
    expect(fake.emitted).toHaveLength(1);
    expect(fake.emitted[0]).toMatchObject({
      type: "log_append",
      records: [{ source: "server", text: expect.stringContaining("OOM-killed") as string }],
    });
  });

  it("a compose service exit never touches the agent-container OOM breaker", () => {
    const { manager, breaker, sessionId } = setup();
    for (let i = 0; i < 5; i++) {
      manager.emit("service_exited", sessionId, {
        serviceName: "dev", containerId: `c${i}`, exitCode: 137, oom: false,
      });
    }
    expect(breaker.getState(sessionId).countInWindow).toBe(0);
    expect(breaker.isTripped(sessionId)).toBe(false);
  });

  async function wireDockerEvents(manager: SessionContainerManager) {
    const eventStream = new EventEmitter();
    await startHealthMonitor(
      {
        docker: { getEvents: vi.fn(async () => eventStream) } as unknown as HealthDeps["docker"],
        containers: new Map(),
        standbySessionIds: new Set<string>(),
        emitter: manager as unknown as HealthDeps["emitter"],
        labelFilters: () => [],
      },
      createHealthMonitorState(),
    );
    return (attributes: Record<string, string>) => eventStream.emit(
      "data",
      Buffer.from(JSON.stringify({
        Action: "die",
        Actor: { ID: "c1", Attributes: { exitCode: "137", ...attributes } },
      })),
    );
  }

  it("a dying egress sidecar produces no compose-service line, end to end", async () => {
    const { manager, fake, logs, sessionId } = setup();
    const die = await wireDockerEvents(manager);

    die({
      "shipit-parent-session": sessionId,
      "shipit-egress-service-sidecar": "true",
      "shipit-egress-parent": "svc-1",
    });

    expect(logs.some((l) => /^\[compose\] \S+ exited with code/.test(l.text))).toBe(false);
    expect(logs).toHaveLength(0);
    expect(fake.emitted).toHaveLength(0);
  });

  it("…while the project's own service still produces exactly that line", async () => {
    const { manager, logs, sessionId } = setup();
    const die = await wireDockerEvents(manager);

    die({ "shipit-parent-session": sessionId, "shipit-service-name": "dev" });

    expect(logs.map((l) => l.text)).toEqual(["[compose] dev exited with code 137."]);
  });

  it("writes no session log line for a dying egress sidecar", () => {
    const { manager, logs, sessionId } = setup();
    manager.emit("session_child_exited", sessionId, {
      containerId: "sidecar-1", exitCode: 137, oom: false, egressSidecar: true,
    });

    expect(logs).toHaveLength(0);
    expect(logs.some((l) => /^\[compose\] \S+ exited with code/.test(l.text))).toBe(false);
  });

  it("still tells the OPERATOR, on the console", () => {
    const { manager, sessionId } = setup();
    const console_ = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      manager.emit("session_child_exited", sessionId, {
        containerId: "sidecar-1", exitCode: 137, oom: false, egressSidecar: true,
      });
      const line = console_.mock.calls.map((c) => String(c[0])).find((t) => t.includes("sidecar-1"));
      expect(line).toContain("egress sidecar exited");
      expect(line).toContain(sessionId);
      expect(line).not.toContain("compose");
    } finally {
      console_.mockRestore();
    }
  });

  it("sends no runner message for a dying egress sidecar, OOM included", () => {
    const { manager, fake, logs, sessionId } = setup();
    manager.emit("session_child_exited", sessionId, {
      containerId: "sidecar-1", exitCode: 137, oom: true, egressSidecar: true,
    });

    expect(fake.emitted).toHaveLength(0);
    expect(logs).toHaveLength(0);
  });

  it("a dying session child never touches the agent-container OOM breaker", () => {
    const { manager, breaker, sessionId } = setup();
    for (let i = 0; i < 5; i++) {
      manager.emit("session_child_exited", sessionId, {
        containerId: `sidecar-${i}`, exitCode: 137, oom: true, egressSidecar: true,
      });
    }
    expect(breaker.getState(sessionId).countInWindow).toBe(0);
    expect(breaker.isTripped(sessionId)).toBe(false);
  });

  it("emits session_memory_exhausted exactly once across both trip paths", () => {
    const { manager, fake, sessionId } = setup();
    manager.emit("container_exited", sessionId, 137, undefined);
    manager.emit("container_exited", sessionId, 137, undefined);
    manager.emit("container_exited", sessionId, 137, undefined);
    manager.emit("container_started", sessionId);
    manager.emit("container_started", sessionId);
    manager.emit("container_started", sessionId);
    const memoryMsgs = fake.emitted.filter((m) => m.type === "session_memory_exhausted");
    expect(memoryMsgs).toHaveLength(1);
  });
});
