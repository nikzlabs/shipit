import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { agentRestartRebuildsServices, killAgent, restartAgent, restartContainer } from "./recovery.js";
import { createOomCircuitBreaker } from "../oom-circuit-breaker.js";
import { createSessionLoopDetector } from "../loop-detector.js";
import type { SessionManager } from "../sessions.js";
import { SessionContainerManager } from "../session-container.js";
import { SessionRunnerRegistry, type SessionRunnerInterface } from "../session-runner.js";
import type { ServiceManager } from "../service-manager.js";
import type { PostInterruptCommitDeps } from "./post-interrupt-commit.js";
import type { WsServerMessage, WsContainerRestarting } from "../../shared/types.js";
import { beginTurnSetup, consumeSetupStop } from "../turn-stop-request.js";
import { takeSessionHold } from "../session-hold.js";

type StubRunner = SessionRunnerInterface & {
  killAgentOnWorker?: (opts?: { timeoutMs?: number }) => Promise<void>;
  serviceManager: ServiceManager | null;
  emitted: WsServerMessage[];
};

function makeStubRunner(sessionId: string, withServiceManager: boolean): StubRunner {
  const emitted: WsServerMessage[] = [];
  const stubMgr = withServiceManager
    ? Object.assign(new EventEmitter(), {
      _stopCalls: 0,
      stop: async function stop(this: { _stopCalls: number }) {
        this._stopCalls += 1;
      },
    }) as unknown as ServiceManager & { _stopCalls: number }
    : null;

  const runner = Object.assign(new EventEmitter(), {
    sessionId,
    sessionDir: "/tmp/x",
    workspaceDir: "/tmp/x",
    running: false,
    queueLength: 0,
    viewerCount: 0,
    lastSseEventAt: 0,
    disposed: false,
    wasInterrupted: false,
    preserveComposeOnDispose: false,
    serviceManager: stubMgr,
    killAgentOnWorkerCalls: 0,
    killAgentOnWorker: async function killAgentOnWorker(this: { killAgentOnWorkerCalls: number }) {
      this.killAgentOnWorkerCalls += 1;
    },
    emitMessage: (msg: WsServerMessage) => { emitted.push(msg); },
    emitted,
    getAgent: () => null,
    setAgent: () => undefined,
    getTurnEventBuffer: () => [],
    attachViewer: () => undefined,
    detachViewer: () => undefined,
    buildPreviewStatus: () => ({ type: "preview_status", running: false } as WsServerMessage),
    dispose: () => undefined,
  }) as unknown as StubRunner;

  return runner;
}

function makeStubContainerManager(opts: {
  hasExisting: boolean;
  finalState?: "running" | "missing";
  createError?: string;
}): SessionContainerManager {
  const order: { name: string; at: number }[] = [];
  let existing = opts.hasExisting
    ? ({ id: "old-container", status: "running" } as { id: string; status: "running" | "starting" | "stopped" | "stopping" | "missing" })
    : null;
  let createError: { error: string; at: number } | null = null;
  let destroyCalls = 0;
  let reapCalls = 0;

  const finalize = () => {
    if (opts.finalState === "missing") {
      createError = { error: opts.createError ?? "no image", at: Date.now() };
    } else if (opts.finalState === "running") {
      existing = { id: "new-container", status: "running" };
    }
  };

  const destroy = async () => {
    destroyCalls += 1;
    order.push({ name: "destroy", at: Date.now() });
    existing = null;
    setTimeout(finalize, 50);
  };

  return {
    get: (_sid: string) => {
      return existing as never;
    },
    destroy,
    destroyAgentContainer: destroy,
    reapOrphans: async () => {
      reapCalls += 1;
      order.push({ name: "reapOrphans", at: Date.now() });
      if (destroyCalls === 0) setTimeout(finalize, 50);
    },
    getLastCreateError: () => createError as never,
    clearCreateError: () => { createError = null; },
    _destroyCalls: () => destroyCalls,
    _reapCalls: () => reapCalls,
    _order: () => order,
  } as unknown as SessionContainerManager;
}

interface StubRegistry {
  _disposeCalls: { sessionId: string; force?: boolean }[];
  _getOrCreateCalls: number;
}

function makeStubRegistry(initial: Record<string, SessionRunnerInterface>, freshRunner?: SessionRunnerInterface): SessionRunnerRegistry & StubRegistry {
  const disposeCalls: { sessionId: string; force?: boolean }[] = [];
  let getOrCreateCalls = 0;
  const runners = new Map<string, SessionRunnerInterface>(Object.entries(initial));
  return {
    get: (sid: string) => runners.get(sid),
    whileReplacing: (_sid: string, restart: () => Promise<unknown>) => restart(),
    dispose: (sid: string, opts?: { force?: boolean }) => {
      disposeCalls.push({ sessionId: sid, force: opts?.force });
      runners.delete(sid);
    },
    getOrCreate: (sid: string) => {
      getOrCreateCalls += 1;
      const r = freshRunner ?? makeStubRunner(sid, false);
      runners.set(sid, r);
      return r;
    },
    _disposeCalls: disposeCalls,
    get _getOrCreateCalls() { return getOrCreateCalls; },
  } as unknown as SessionRunnerRegistry & StubRegistry;
}

const sessionManager = {
  get: (sid: string) =>
    sid === "rescue-1"
      ? { id: sid, title: "t", workspaceDir: "/tmp/ws" }
      : undefined,
} as unknown as SessionManager;

describe("restartContainer (docs/124 §3.1, §3.2)", () => {
  it("emits phases in order and exercises the deep-restart flow", async () => {
    const oldRunner = makeStubRunner("rescue-1", true);
    const freshRunner = makeStubRunner("rescue-1", false);
    const registry = makeStubRegistry({ "rescue-1": oldRunner }, freshRunner);
    const cm = makeStubContainerManager({ hasExisting: true, finalState: "running" });

    const result = await restartContainer(
      {
        sessionManager,
        containerManager: cm,
        runnerRegistry: registry,
        defaultAgentId: "claude" as never,
      },
      "rescue-1",
    );

    expect(result).toMatchObject({ ok: true, newContainerState: "running", noContainer: false });

    expect((oldRunner.serviceManager as unknown as { _stopCalls: number })._stopCalls).toBe(1);

    expect((oldRunner as unknown as { killAgentOnWorkerCalls: number }).killAgentOnWorkerCalls).toBe(1);

    expect(registry._disposeCalls).toEqual([{ sessionId: "rescue-1", force: true }]);

    const cmAny = cm as unknown as { _destroyCalls: () => number; _reapCalls: () => number; _order: () => { name: string }[] };
    expect(cmAny._destroyCalls()).toBe(1);
    expect(cmAny._reapCalls()).toBe(1);
    expect(cmAny._order().map((o) => o.name)).toEqual(["destroy", "reapOrphans"]);

    expect(registry._getOrCreateCalls).toBe(1);

    const phases = oldRunner.emitted
      .filter((m): m is WsContainerRestarting => m.type === "container_restarting")
      .map((m) => m.phase);
    expect(phases).toContain("stopping_stack");
    expect(phases).toContain("destroying_container");
    expect(phases).toContain("creating_container");

    const freshPhases = freshRunner.emitted
      .filter((m): m is WsContainerRestarting => m.type === "container_restarting")
      .map((m) => m.phase);
    expect(freshPhases).toContain("starting_stack");
    expect(freshPhases).toContain("ready");
  });

  it("emits phase=failed with reason=create_failed when creation errors", async () => {
    const oldRunner = makeStubRunner("rescue-1", false);
    const freshRunner = makeStubRunner("rescue-1", false);
    const registry = makeStubRegistry({ "rescue-1": oldRunner }, freshRunner);
    const cm = makeStubContainerManager({ hasExisting: true, finalState: "missing", createError: "no docker daemon" });

    const result = await restartContainer(
      {
        sessionManager,
        containerManager: cm,
        runnerRegistry: registry,
        defaultAgentId: "claude" as never,
      },
      "rescue-1",
    );

    expect(result.newContainerState).toBe("missing");
    expect(result.error).toBe("no docker daemon");

    const failed = freshRunner.emitted
      .filter((m): m is WsContainerRestarting => m.type === "container_restarting")
      .find((m) => m.phase === "failed");
    expect(failed).toBeDefined();
    expect(failed).toMatchObject({ phase: "failed", reason: "create_failed", message: "no docker daemon" });
  });

  it("surfaces lastInterruptError when the kill fails", async () => {
    const oldRunner = makeStubRunner("rescue-1", false);
    oldRunner.killAgentOnWorker = async () => { throw new Error("worker timeout"); };
    const freshRunner = makeStubRunner("rescue-1", false);
    const registry = makeStubRegistry({ "rescue-1": oldRunner }, freshRunner);
    const cm = makeStubContainerManager({ hasExisting: true, finalState: "running" });

    await restartContainer(
      {
        sessionManager,
        containerManager: cm,
        runnerRegistry: registry,
        defaultAgentId: "claude" as never,
      },
      "rescue-1",
    );

    const sessionStatus = oldRunner.emitted.find(
      (m): m is Extract<WsServerMessage, { type: "session_status" }> => m.type === "session_status",
    );
    expect(sessionStatus).toBeDefined();
    expect(sessionStatus?.lastInterruptError).toMatch(/worker timeout/);
  });

  it("noContainer=true when no container existed", async () => {
    const oldRunner = makeStubRunner("rescue-1", false);
    const freshRunner = makeStubRunner("rescue-1", false);
    const registry = makeStubRegistry({ "rescue-1": oldRunner }, freshRunner);
    const cm = makeStubContainerManager({ hasExisting: false, finalState: "running" });

    const result = await restartContainer(
      {
        sessionManager,
        containerManager: cm,
        runnerRegistry: registry,
        defaultAgentId: "claude" as never,
      },
      "rescue-1",
    );

    expect(result.noContainer).toBe(true);
    const cmAny = cm as unknown as { _destroyCalls: () => number; _reapCalls: () => number };
    expect(cmAny._destroyCalls()).toBe(1);
    expect(cmAny._reapCalls()).toBe(1);
  });
});

describe("restartAgent (docs/127)", () => {
  it("destroys and recreates the agent container WITHOUT touching compose", async () => {
    const oldRunner = makeStubRunner("rescue-1", true);
    const freshRunner = makeStubRunner("rescue-1", false);
    const registry = makeStubRegistry({ "rescue-1": oldRunner }, freshRunner);
    const cm = makeStubContainerManager({ hasExisting: true, finalState: "running" });

    const result = await restartAgent(
      {
        sessionManager,
        containerManager: cm,
        runnerRegistry: registry,
        defaultAgentId: "claude" as never,
      },
      "rescue-1",
    );

    expect(result).toMatchObject({ ok: true, newContainerState: "running" });

    expect((oldRunner.serviceManager as unknown as { _stopCalls: number })._stopCalls).toBe(0);

    expect((oldRunner as unknown as { killAgentOnWorkerCalls: number }).killAgentOnWorkerCalls).toBe(1);

    expect((oldRunner as unknown as { preserveComposeOnDispose: boolean }).preserveComposeOnDispose).toBe(true);

    expect(registry._disposeCalls).toEqual([{ sessionId: "rescue-1", force: true }]);

    const cmAny = cm as unknown as { _destroyCalls: () => number; _reapCalls: () => number; _order: () => { name: string }[] };
    expect(cmAny._destroyCalls()).toBe(1);

    expect(cmAny._reapCalls()).toBe(0);

    expect(registry._getOrCreateCalls).toBe(1);
  });

  it("emits restarting_agent phase but not the compose phases", async () => {
    const oldRunner = makeStubRunner("restart-1", true);
    const freshRunner = makeStubRunner("restart-1", false);
    const registry = makeStubRegistry({ "restart-1": oldRunner }, freshRunner);
    const cm = makeStubContainerManager({ hasExisting: true, finalState: "running" });

    await restartAgent(
      {
        sessionManager: {
          get: (sid: string) =>
            sid === "restart-1"
              ? { id: sid, title: "t", workspaceDir: "/tmp/ws" }
              : undefined,
        } as unknown as SessionManager,
        containerManager: cm,
        runnerRegistry: registry,
        defaultAgentId: "claude" as never,
      },
      "restart-1",
    );

    const phases = [
      ...oldRunner.emitted,
      ...freshRunner.emitted,
    ]
      .filter((m): m is WsContainerRestarting => m.type === "container_restarting")
      .map((m) => m.phase);

    expect(phases).toContain("restarting_agent");
    expect(phases).toContain("destroying_container");
    expect(phases).toContain("creating_container");
    expect(phases).toContain("ready");
    expect(phases).not.toContain("stopping_stack");
    expect(phases).not.toContain("starting_stack");
  });

  it("emits phase=failed when the new container can't be created", async () => {
    const oldRunner = makeStubRunner("rescue-1", false);
    const freshRunner = makeStubRunner("rescue-1", false);
    const registry = makeStubRegistry({ "rescue-1": oldRunner }, freshRunner);
    const cm = makeStubContainerManager({
      hasExisting: true,
      finalState: "missing",
      createError: "image pull failed",
    });

    const result = await restartAgent(
      {
        sessionManager,
        containerManager: cm,
        runnerRegistry: registry,
        defaultAgentId: "claude" as never,
      },
      "rescue-1",
    );

    expect(result.newContainerState).toBe("missing");
    expect(result.error).toBe("image pull failed");

    const failed = freshRunner.emitted
      .filter((m): m is WsContainerRestarting => m.type === "container_restarting")
      .find((m) => m.phase === "failed");
    expect(failed).toMatchObject({
      phase: "failed",
      reason: "create_failed",
      message: "image pull failed",
    });
  });

  it("surfaces lastInterruptError when kill fails but still proceeds", async () => {
    const oldRunner = makeStubRunner("rescue-1", false);
    oldRunner.killAgentOnWorker = async () => { throw new Error("worker EHOSTUNREACH"); };
    const freshRunner = makeStubRunner("rescue-1", false);
    const registry = makeStubRegistry({ "rescue-1": oldRunner }, freshRunner);
    const cm = makeStubContainerManager({ hasExisting: true, finalState: "running" });

    const result = await restartAgent(
      {
        sessionManager,
        containerManager: cm,
        runnerRegistry: registry,
        defaultAgentId: "claude" as never,
      },
      "rescue-1",
    );

    expect(result.newContainerState).toBe("running");

    const sessionStatus = oldRunner.emitted.find(
      (m): m is Extract<WsServerMessage, { type: "session_status" }> => m.type === "session_status",
    );
    expect(sessionStatus).toBeDefined();
    expect(sessionStatus?.lastInterruptError).toMatch(/worker EHOSTUNREACH/);
  });

  it("two consecutive restartAgent calls each preserve compose (idempotent chaining)", async () => {
    const r0 = makeStubRunner("rescue-1", true);
    const r1 = makeStubRunner("rescue-1", true);
    const r2 = makeStubRunner("rescue-1", true);

    const handouts = [r1, r2];
    const disposeCalls: { sessionId: string; force?: boolean }[] = [];
    let getOrCreateCalls = 0;
    const runners = new Map<string, SessionRunnerInterface>([["rescue-1", r0]]);
    const registry = {
      get: (sid: string) => runners.get(sid),
      whileReplacing: (_sid: string, restart: () => Promise<unknown>) => restart(),
      dispose: (sid: string, opts?: { force?: boolean }) => {
        disposeCalls.push({ sessionId: sid, force: opts?.force });
        runners.delete(sid);
      },
      getOrCreate: (sid: string) => {
        getOrCreateCalls += 1;
        const next = handouts.shift();
        if (!next) throw new Error("test ran out of runners");
        runners.set(sid, next);
        return next;
      },
    } as unknown as SessionRunnerRegistry;

    const cm1 = makeStubContainerManager({ hasExisting: true, finalState: "running" });
    const result1 = await restartAgent(
      {
        sessionManager,
        containerManager: cm1,
        runnerRegistry: registry,
        defaultAgentId: "claude" as never,
      },
      "rescue-1",
    );
    expect(result1.newContainerState).toBe("running");
    expect((r0 as unknown as { preserveComposeOnDispose: boolean }).preserveComposeOnDispose).toBe(true);
    expect((r1 as unknown as { preserveComposeOnDispose: boolean }).preserveComposeOnDispose).toBe(false);

    const cm2 = makeStubContainerManager({ hasExisting: true, finalState: "running" });
    const result2 = await restartAgent(
      {
        sessionManager,
        containerManager: cm2,
        runnerRegistry: registry,
        defaultAgentId: "claude" as never,
      },
      "rescue-1",
    );
    expect(result2.newContainerState).toBe("running");
    expect((r1 as unknown as { preserveComposeOnDispose: boolean }).preserveComposeOnDispose).toBe(true);
    expect((r2 as unknown as { preserveComposeOnDispose: boolean }).preserveComposeOnDispose).toBe(false);

    // This stub cannot test the disposed handler; service-manager-adoption.test.ts covers it.
    expect((cm1 as unknown as { _reapCalls: () => number })._reapCalls()).toBe(0);
    expect((cm2 as unknown as { _reapCalls: () => number })._reapCalls()).toBe(0);
    expect(disposeCalls).toHaveLength(2);
    expect(disposeCalls.every((c) => c.force === true)).toBe(true);
    expect(getOrCreateCalls).toBe(2);
  });

});

describe("recovery clears BOTH the OOM breaker and the loop detector", () => {
  it("restartContainer forgets the loop-detector window and un-trips the breaker", async () => {
    const oomBreaker = createOomCircuitBreaker();
    const loopDetector = createSessionLoopDetector();

    loopDetector.recordContainerStarted("rescue-1");
    loopDetector.recordContainerStarted("rescue-1");
    const alert = loopDetector.recordContainerStarted("rescue-1");
    expect(alert).not.toBeNull();
    oomBreaker.forceTrip("rescue-1");
    expect(oomBreaker.isTripped("rescue-1")).toBe(true);

    const oldRunner = makeStubRunner("rescue-1", false);
    const freshRunner = makeStubRunner("rescue-1", false);
    const registry = makeStubRegistry({ "rescue-1": oldRunner }, freshRunner);
    const cm = makeStubContainerManager({ hasExisting: true, finalState: "running" });

    await restartContainer(
      {
        sessionManager,
        containerManager: cm,
        runnerRegistry: registry,
        defaultAgentId: "claude" as never,
        oomBreaker,
        loopDetector,
      },
      "rescue-1",
    );

    expect(oomBreaker.isTripped("rescue-1")).toBe(false);
    // Without forget() the alert cooldown would also return null for the third start.
    loopDetector.recordContainerStarted("rescue-1");
    loopDetector.recordContainerStarted("rescue-1");
    expect(loopDetector.recordContainerStarted("rescue-1")).not.toBeNull();
  });

  it("restartAgent forgets the loop-detector window and un-trips the breaker", async () => {
    const oomBreaker = createOomCircuitBreaker();
    const loopDetector = createSessionLoopDetector();

    loopDetector.recordContainerStarted("rescue-1");
    loopDetector.recordContainerStarted("rescue-1");
    loopDetector.recordContainerStarted("rescue-1");
    oomBreaker.forceTrip("rescue-1");
    expect(oomBreaker.isTripped("rescue-1")).toBe(true);

    const oldRunner = makeStubRunner("rescue-1", false);
    const freshRunner = makeStubRunner("rescue-1", false);
    const registry = makeStubRegistry({ "rescue-1": oldRunner }, freshRunner);
    const cm = makeStubContainerManager({ hasExisting: true, finalState: "running" });

    await restartAgent(
      {
        sessionManager,
        containerManager: cm,
        runnerRegistry: registry,
        defaultAgentId: "claude" as never,
        oomBreaker,
        loopDetector,
      },
      "rescue-1",
    );

    expect(oomBreaker.isTripped("rescue-1")).toBe(false);
    // Without forget() the alert cooldown would also return null for the third start.
    loopDetector.recordContainerStarted("rescue-1");
    loopDetector.recordContainerStarted("rescue-1");
    expect(loopDetector.recordContainerStarted("rescue-1")).not.toBeNull();
  });
});

describe("a restart flushes the killed turn's work before the runner goes away", () => {
  function makeFlushDeps(opts: { ahead: number; commitHash?: string }) {
    const calls: string[] = [];
    const autoCommit = async () => {
      calls.push("autoCommit");
      return {
        commitHash: opts.commitHash ?? null,
        parentHash: null,
        conflictedFiles: [],
        rebaseInProgress: false,
        secretFindings: [],
        unreadable: null,
      };
    };
    const git = {
      autoCommit,
      getHeadHash: async () => "head1",
      currentBranchOrNull: async () => "shipit/abc",
      aheadBehind: async () => ({ ahead: opts.ahead, behind: 0 }),
      isAncestor: async () => true,
      isRebaseInProgress: async () => false,
      isMergeOrSequencerInProgress: async () => false,
    };
    const commitSessionManager = {
      get: (sid: string) => ({ id: sid, title: "t", workspaceDir: "/tmp/ws" }),
      getPrStatus: () => null,
      getSecretBlock: () => undefined,
      setSecretBlock: () => undefined,
      setWorkspaceBlock: () => false,
    } as unknown as SessionManager;
    const postInterruptCommitDeps = {
      sessionManager: commitSessionManager,
      chatHistoryManager: { append: () => undefined, updateLastMessage: () => null, indexOfMessageId: () => -1 },
      prStatusPoller: {},
      githubAuthManager: {},
      credentialStore: {},
      generateText: async () => "",
      createGitManager: () => git,
      scheduleAutoPush: () => { calls.push("scheduleAutoPush"); },
    } as unknown as PostInterruptCommitDeps;
    return { calls, postInterruptCommitDeps };
  }

  it.each([["restartAgent", restartAgent], ["restartContainer", restartContainer]] as const)("%s commits and arms the push before disposing the runner", async (_name, restart) => {
    const oldRunner = makeStubRunner("rescue-1", false);
    const registry = makeStubRegistry({ "rescue-1": oldRunner }, makeStubRunner("rescue-1", false));
    const { calls, postInterruptCommitDeps } = makeFlushDeps({ ahead: 1 });
    const originalDispose = registry.dispose.bind(registry);
    registry.dispose = (sid: string, o?: { force?: boolean }) => {
      calls.push("dispose");
      originalDispose(sid, o);
    };

    await restart(
      {
        sessionManager,
        containerManager: makeStubContainerManager({ hasExisting: true, finalState: "running" }),
        runnerRegistry: registry,
        defaultAgentId: "claude" as never,
        postInterruptCommitDeps,
      },
      "rescue-1",
    );

    expect(calls).toEqual(["autoCommit", "scheduleAutoPush", "dispose"]);
  });

  // The ordinary terminal sequence is memoized and arms its own push. Arming mid-PR-push is
  // the non-fast-forward rejection the post-turn ordering exists to avoid.
  it("arms no push when the ordinary post-turn sequence runs and has committed", async () => {
    const oldRunner = makeStubRunner("rescue-1", false);
    (oldRunner as unknown as { postTurnWorkInFlight: boolean }).postTurnWorkInFlight = true;
    const registry = makeStubRegistry({ "rescue-1": oldRunner }, makeStubRunner("rescue-1", false));
    const { calls, postInterruptCommitDeps } = makeFlushDeps({ ahead: 1 });

    await restartAgent(
      {
        sessionManager,
        containerManager: makeStubContainerManager({ hasExisting: true, finalState: "running" }),
        runnerRegistry: registry,
        defaultAgentId: "claude" as never,
        postInterruptCommitDeps,
      },
      "rescue-1",
    );

    expect(calls).toEqual(["autoCommit"]);
  });

  it("commits and pushes edits that no post-turn sequence committed, also while one is in flight", async () => {
    const oldRunner = makeStubRunner("rescue-1", false);
    Object.assign(oldRunner, { postTurnWorkInFlight: true, turnCommitPending: true });
    const registry = makeStubRegistry({ "rescue-1": oldRunner }, makeStubRunner("rescue-1", false));
    const { calls, postInterruptCommitDeps } = makeFlushDeps({ ahead: 1, commitHash: "abc1234" });
    await restartContainer(
      {
        sessionManager,
        containerManager: makeStubContainerManager({ hasExisting: true, finalState: "running" }),
        runnerRegistry: registry,
        defaultAgentId: "claude" as never,
        postInterruptCommitDeps,
      },
      "rescue-1",
    );
    expect(calls).toEqual(["autoCommit", "scheduleAutoPush"]);
  });

  it("still restarts when no commit deps are wired", async () => {
    const oldRunner = makeStubRunner("rescue-1", false);
    const registry = makeStubRegistry({ "rescue-1": oldRunner }, makeStubRunner("rescue-1", false));

    const result = await restartAgent(
      {
        sessionManager,
        containerManager: makeStubContainerManager({ hasExisting: true, finalState: "running" }),
        runnerRegistry: registry,
        defaultAgentId: "claude" as never,
      },
      "rescue-1",
    );

    expect(result).toMatchObject({ ok: true });
  });
});

describe("restartAgent carryQueue — queued messages survive an agent-requested restart (docs/321)", () => {
  function queueTwo(runner: SessionRunnerInterface): { dropped: number } {
    const counts = { dropped: 0 };
    runner.enqueue({
      text: "first",
      execution: "dispatched",
      onTurnComplete: (outcome) => { if (outcome.status === "dropped") counts.dropped += 1; },
    });
    runner.enqueue({ text: "second", execution: "interactive" });
    return counts;
  }

  it("moves the queue to the replacement, in order, and holds it until the caller releases", async () => {
    const registry = new SessionRunnerRegistry();
    const old = registry.getOrCreate("rescue-1", "/tmp/ws", "claude");
    const counts = queueTwo(old);

    const result = await restartAgent(
      {
        sessionManager,
        containerManager: makeStubContainerManager({ hasExisting: true, finalState: "running" }),
        runnerRegistry: registry,
        defaultAgentId: "claude" as never,
      },
      "rescue-1",
      { carryQueue: true },
    );

    const replacement = registry.get("rescue-1");
    expect(old.disposed).toBe(true);
    expect(replacement).toBeDefined();
    expect(replacement).not.toBe(old);
    expect(replacement!.messageQueue.map((m) => m.text)).toEqual(["first", "second"]);
    expect(counts.dropped).toBe(0);
    expect(replacement!.sessionHold).not.toBeNull();
    // Leased too: the idle enforcer must not reclaim the runner holding the carried queue.
    expect(replacement!.postTurnWorkInFlight).toBe(true);
    expect(result.held?.runner).toBe(replacement);

    result.held!.release();
    result.held!.release();
    expect(replacement!.sessionHold).toBeNull();
    expect(replacement!.postTurnWorkInFlight).toBe(false);
  });

  it("carries a message sent while no runner was registered, which queued on the held old runner", async () => {
    const registry = new SessionRunnerRegistry();
    const old = registry.getOrCreate("rescue-1", "/tmp/ws", "claude");
    takeSessionHold(old);
    const cm = makeStubContainerManager({ hasExisting: true, finalState: "running" });
    const destroy = cm.destroyAgentContainer.bind(cm);
    (cm as unknown as { destroyAgentContainer: (id: string) => Promise<void> }).destroyAgentContainer =
      async (id: string) => {
        // The chat path resolves the socket's attached runner while the registry is empty.
        expect(registry.get("rescue-1")).toBeUndefined();
        old.enqueue({ text: "sent in the gap", execution: "interactive" });
        await destroy(id);
      };

    await restartAgent(
      { sessionManager, containerManager: cm, runnerRegistry: registry, defaultAgentId: "claude" as never },
      "rescue-1",
      { carryQueue: true },
    );

    expect(registry.get("rescue-1")!.messageQueue.map((m) => m.text)).toEqual(["sent in the gap"]);
  });

  it("carries every accepted message, also past the queue's cap, and still hands over the hold", async () => {
    const registry = new SessionRunnerRegistry();
    const old = registry.getOrCreate("rescue-1", "/tmp/ws", "claude");
    for (let i = 0; i < 50; i++) old.enqueue({ text: `queued ${i}`, execution: "interactive" });
    takeSessionHold(old);
    const cm = makeStubContainerManager({ hasExisting: true, finalState: "running" });
    const destroy = cm.destroyAgentContainer.bind(cm);
    (cm as unknown as { destroyAgentContainer: (id: string) => Promise<void> }).destroyAgentContainer =
      async (id: string) => {
        old.enqueue({ text: "sent in the gap", execution: "interactive" });
        await destroy(id);
      };

    const result = await restartAgent(
      { sessionManager, containerManager: cm, runnerRegistry: registry, defaultAgentId: "claude" as never },
      "rescue-1",
      { carryQueue: true },
    );

    const replacement = registry.get("rescue-1")!;
    expect(replacement.queueLength).toBe(51);
    expect(replacement.messageQueue.at(-1)?.text).toBe("sent in the gap");
    expect(result.held?.runner).toBe(replacement);
    result.held!.release();
    expect(replacement.sessionHold).toBeNull();
  });

  it("the Restart agent container button, which does not ask, still drops the queue", async () => {
    const registry = new SessionRunnerRegistry();
    const old = registry.getOrCreate("rescue-1", "/tmp/ws", "claude");
    const counts = queueTwo(old);

    const result = await restartAgent(
      {
        sessionManager,
        containerManager: makeStubContainerManager({ hasExisting: true, finalState: "running" }),
        runnerRegistry: registry,
        defaultAgentId: "claude" as never,
      },
      "rescue-1",
    );

    expect(counts.dropped).toBe(1);
    expect(registry.get("rescue-1")!.queueLength).toBe(0);
    expect(registry.get("rescue-1")!.sessionHold).toBeNull();
    expect(result.held).toBeUndefined();
  });
});

describe("killAgent — Stop, and a turn that started while it waited (docs/324-agent-requested-compaction)", () => {
  function setupKill(onKill?: (runner: StubRunner) => void) {
    const runner = Object.assign(makeStubRunner("rescue-1", false), {
      running: true,
      turnEpoch: 3,
      messageQueue: [],
      getQueueSnapshot: () => [],
    }) as StubRunner;
    runner.killAgentOnWorker = async () => { onKill?.(runner); };
    const dropped: string[] = [];
    const deps = {
      sessionManager: {
        get: sessionManager.get,
        dropPendingCompactionNote: (sid: string) => { dropped.push(sid); },
      } as unknown as SessionManager,
      containerManager: null,
      runnerRegistry: makeStubRegistry({ "rescue-1": runner }),
      defaultAgentId: "claude" as const,
    };
    return { runner, deps, dropped };
  }

  it("marks the killed turn idle, and drops the note of a requested compaction (req 10)", async () => {
    const { runner, deps, dropped } = setupKill();
    await expect(killAgent(deps, "rescue-1")).resolves.toEqual({ killed: true, noop: false });
    expect(runner.running).toBe(false);
    expect(dropped).toEqual(["rescue-1"]);
  });

  it("lets a turn in setup end itself, as Stop does", async () => {
    const { runner, deps } = setupKill(() => { throw new Error("No agent running"); });
    beginTurnSetup(runner);
    await expect(killAgent(deps, "rescue-1", { stoppedByUser: true })).resolves.toEqual({ killed: true, noop: false });
    expect(runner.running).toBe(true);
    // A resident whose exit was missed must not hold the turn's end back.
    expect(runner.getAgent()).toBeNull();
    expect(consumeSetupStop(runner)).toBe(true);
  });

  it("does not stop a turn in setup when the kill is not the user's, as after a plugin install", async () => {
    const { runner, deps } = setupKill(() => { throw new Error("No agent running"); });
    beginTurnSetup(runner);
    await expect(killAgent(deps, "rescue-1")).rejects.toMatchObject({ statusCode: 502 });
    expect(consumeSetupStop(runner)).toBe(false);
  });

  it.each([
    ["the worker cannot be reached", "connect ECONNREFUSED", true],
    ["the worker has no process for a turn past its setup", "No agent running", false],
  ])("reports a failure when %s", async (_name, message, inSetup) => {
    const { runner, deps } = setupKill(() => { throw new Error(message); });
    if (inSetup) beginTurnSetup(runner);
    await expect(killAgent(deps, "rescue-1", { stoppedByUser: true })).rejects.toMatchObject({ statusCode: 502 });
  });

  it("leaves a turn that started while the kill was awaited running", async () => {
    // The killed turn ended meanwhile and its post-turn step started the requested compaction.
    const { runner, deps } = setupKill((r) => { r.turnEpoch += 1; r.running = true; });
    await killAgent(deps, "rescue-1");
    expect(runner.running).toBe(true);
  });

  it("leaves a successor still in setup running — its epoch has not moved yet", async () => {
    const { runner, deps } = setupKill((r) => { beginTurnSetup(r); r.running = true; });
    await killAgent(deps, "rescue-1");
    expect(runner.running).toBe(true);
  });
});

describe("agentRestartRebuildsServices", () => {
  const STARTED_CONTAINED = { isolated: true, dns: true, proxy: true, policy: "contained" as const };
  let savedEnv: NodeJS.ProcessEnv;
  beforeEach(() => {
    savedEnv = { ...process.env };
    process.env.SESSION_EGRESS_ENFORCE = "1";
    delete process.env.SESSION_EGRESS_DNS;
    delete process.env.SESSION_EGRESS_PROXY;
  });
  afterEach(() => {
    process.env = savedEnv;
  });

  function containerManager(contained: boolean): SessionContainerManager {
    return new SessionContainerManager({
      docker: {} as never,
      imageName: "shipit-session-worker:test",
      networkName: "shipit-test",
      skipHealthCheck: true,
      stackName: "shipit-test",
      resolveEgressConfig: () => ({ contained, extraHosts: [] }),
    });
  }
  const mgr = { egressContainment: () => STARTED_CONTAINED };

  it("is true when services started contained and the session is open now", () => {
    expect(agentRestartRebuildsServices(mgr, containerManager(false), "s1")).toBe(true);
  });

  it("is false when the replacement starts under the same containment", () => {
    expect(agentRestartRebuildsServices(mgr, containerManager(true), "s1")).toBe(false);
  });

  it("is true when only the DNS and proxy containment would differ", () => {
    process.env.SESSION_EGRESS_DNS = "0";
    expect(agentRestartRebuildsServices(mgr, containerManager(true), "s1")).toBe(true);
  });

  it("is false when the session has no compose stack", () => {
    expect(agentRestartRebuildsServices(undefined, containerManager(false), "s1")).toBe(false);
  });
});
