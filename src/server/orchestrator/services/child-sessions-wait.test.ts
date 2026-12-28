import { describe, it, expect, beforeEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { DatabaseManager } from "../../shared/database.js";
import { SessionManager } from "../sessions.js";
import { SessionRunnerRegistry, type SessionRunnerInterface } from "../session-runner.js";
import { waitForChildIdle, registerMergeWatch, ResolvedChildWatchError } from "./child-sessions.js";
import { takeSessionHold, type SessionHold } from "../session-hold.js";
import { ServiceError } from "./types.js";
import type { PrStatusSummary } from "../../shared/types/github-types.js";

const NO_RUNNERS = { get: () => undefined };
const PARENT = "parent_1";
const CHILD = "child_1";

function trackParentAndChild(): SessionManager {
  const sessionManager = new SessionManager(new DatabaseManager(":memory:"));
  sessionManager.track(PARENT, "Parent", "/tmp/parent");
  sessionManager.track(CHILD, "Child", "/tmp/child");
  sessionManager.setParentSession(CHILD, PARENT);
  return sessionManager;
}

class StubRunner extends EventEmitter {
  running = false;
  queueLength = 0;
  lastTurnErrored = false;
  viewerCount = 0;
  sessionHold: SessionHold | null = null;
  dispose(): void {}
  backgroundWorkDescriptions: string[] = [];
  disposed = false;
  verifyCalls = 0;
  verifyEffect?: () => void;
  async verifyRunningState(): Promise<boolean> {
    this.verifyCalls++;
    this.verifyEffect?.();
    return this.running;
  }
}

function asRunner(stub: StubRunner): SessionRunnerInterface {
  return stub as unknown as SessionRunnerInterface;
}

describe("waitForChildIdle (docs/182)", () => {
  let sessionManager: SessionManager;

  beforeEach(() => { sessionManager = trackParentAndChild(); });

  function registryWith(stub: StubRunner): SessionRunnerRegistry {
    const registry = new SessionRunnerRegistry({ runnerFactory: () => asRunner(stub) });
    registry.getOrCreate(CHILD, "/tmp/child", "claude");
    return registry;
  }

  it("returns idle immediately when the runner is already idle", async () => {
    const stub = new StubRunner();
    const result = await waitForChildIdle(sessionManager, registryWith(stub), PARENT, CHILD, {
      timeoutMs: 10_000,
    });
    expect(result.outcome).toBe("idle");
    expect(result.idle).toBe(true);
    expect(result.timedOut).toBe(false);
  });

  it("returns the error outcome when the runner records a turn error", async () => {
    const stub = new StubRunner();
    stub.lastTurnErrored = true;
    const result = await waitForChildIdle(sessionManager, registryWith(stub), PARENT, CHILD, {
      timeoutMs: 10_000,
    });
    expect(result.outcome).toBe("error");
    expect(result.idle).toBe(false);
    expect(result.child.status).toBe("error");
  });

  it("derives the error outcome from the persisted flag after a runner restart", async () => {
    sessionManager.setLastTurnErrored(CHILD, true);
    const registry = new SessionRunnerRegistry({ runnerFactory: () => asRunner(new StubRunner()) });
    const result = await waitForChildIdle(sessionManager, registry, PARENT, CHILD, {
      timeoutMs: 10_000,
    });
    expect(result.outcome).toBe("error");
  });

  it("returns archived when the child has been user-archived", async () => {
    const stub = new StubRunner();
    stub.running = true;
    sessionManager.archive(CHILD);
    const result = await waitForChildIdle(sessionManager, registryWith(stub), PARENT, CHILD, {
      timeoutMs: 10_000,
    });
    expect(result.outcome).toBe("archived");
    expect(result.idle).toBe(true);
  });

  it("reconciles a stuck running=true on a viewerless child (vector #5)", async () => {
    const stub = new StubRunner();
    stub.running = true;
    stub.verifyEffect = () => {
      stub.running = false;
    };
    const start = Date.now();
    const result = await waitForChildIdle(sessionManager, registryWith(stub), PARENT, CHILD, {
      timeoutMs: 60_000,
    });
    expect(stub.verifyCalls).toBe(1);
    expect(result.outcome).toBe("idle");
    expect(Date.now() - start).toBeLessThan(5_000);
  });

  it("returns pending when a bounded segment elapses with the child still running", async () => {
    const stub = new StubRunner();
    stub.running = true;
    const result = await waitForChildIdle(sessionManager, registryWith(stub), PARENT, CHILD, {
      timeoutMs: 10_000,
      segmentMs: 40,
    });
    expect(result.outcome).toBe("pending");
    expect(result.pending).toBe(true);
    expect(result.idle).toBe(false);
  });

  it("times out (legacy single long-poll) when no segment is given and the child stays running", async () => {
    const stub = new StubRunner();
    stub.running = true;
    const result = await waitForChildIdle(sessionManager, registryWith(stub), PARENT, CHILD, {
      timeoutMs: 40,
    });
    expect(result.outcome).toBe("timed-out");
    expect(result.timedOut).toBe(true);
  });

  it("wakes on the runner's idle event and re-derives the outcome", async () => {
    const stub = new StubRunner();
    stub.running = true;
    const waitPromise = waitForChildIdle(sessionManager, registryWith(stub), PARENT, CHILD, {
      timeoutMs: 10_000,
    });
    await vi.waitFor(() => expect(stub.listenerCount("idle")).toBeGreaterThan(0));
    stub.running = false;
    stub.emit("idle");
    const result = await waitPromise;
    expect(result.outcome).toBe("idle");
  });

  describe("when the child's runner goes away", () => {
    function disposeAfterStart(opts: { segmentMs?: number }) {
      const stub = new StubRunner();
      stub.running = true;
      const waitPromise = waitForChildIdle(sessionManager, registryWith(stub), PARENT, CHILD, { timeoutMs: 10_000, ...opts });
      const dispose = async (): Promise<void> => {
        await vi.waitFor(() => expect(stub.listenerCount("idle")).toBeGreaterThan(0));
        stub.disposed = true;
        stub.emit("disposed");
      };
      return { waitPromise, dispose };
    }

    it("asks the caller to poll again when the child is not archived: a restart or a failed start", async () => {
      const { waitPromise, dispose } = disposeAfterStart({ segmentMs: 5_000 });
      await dispose();
      expect(await waitPromise).toMatchObject({ outcome: "pending", idle: false });
    });

    it("does not call the child idle before a restart has made the runner that takes over its queue", async () => {
      const stub = new StubRunner();
      stub.running = true;
      const registry = registryWith(stub);
      const poll = () => waitForChildIdle(sessionManager, registry, PARENT, CHILD, { timeoutMs: 10_000, segmentMs: 40 });
      await registry.whileReplacing(CHILD, async () => {
        stub.disposed = true;
        stub.emit("disposed");
        expect((await poll()).outcome).toBe("pending");
        stub.disposed = false;
        stub.running = false;
        // A viewer that reconnects can make the next runner before the restart hands it the queue.
        registry.getOrCreate(CHILD, "/tmp/child", "claude");
        expect((await poll()).outcome).toBe("pending");
      });
      stub.sessionHold = takeSessionHold(registry.getOrCreate(CHILD, "/tmp/child", "claude"));
      expect((await poll()).outcome).toBe("pending");
      stub.sessionHold = null;
      expect((await poll()).outcome).toBe("idle");
    });

    it("does not call the child idle when a restart starts during the check of its worker", async () => {
      const stub = new StubRunner();
      stub.running = true;
      const registry = registryWith(stub);
      let finishRestart = () => {};
      stub.verifyEffect = () => {
        void registry.whileReplacing(CHILD, () => new Promise<void>((resolve) => { finishRestart = resolve; }));
        stub.disposed = true;
      };
      const result = await waitForChildIdle(sessionManager, registry, PARENT, CHILD, { timeoutMs: 10_000, segmentMs: 40 });
      expect(result.outcome).toBe("pending");
      finishRestart();
    });

    it("reports the child's own state to a caller that does not poll", async () => {
      const { waitPromise, dispose } = disposeAfterStart({});
      sessionManager.setLastTurnErrored(CHILD, true);
      await dispose();
      expect(await waitPromise).toMatchObject({ outcome: "error", idle: false });
    });

    it("reports archived while an archive tears the child down, before the row says so", async () => {
      const { waitPromise, dispose } = disposeAfterStart({ segmentMs: 5_000 });
      await sessionManager.whileArchiving(CHILD, dispose);
      expect(await waitPromise).toMatchObject({ outcome: "archived", idle: true });
    });
  });
});

describe("registerMergeWatch — arm-time archived guards (docs/196)", () => {
  let sessionManager: SessionManager;

  beforeEach(() => { sessionManager = trackParentAndChild(); });

  it("arms a watch when both parent and child are active", () => {
    const res = registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD);
    expect(res).toMatchObject({ childId: CHILD, state: "armed", alreadyArmed: false });
    expect(sessionManager.getMergeWatch(CHILD)?.state).toBe("armed");
    expect(sessionManager.getMergeWatch(CHILD)?.parentSessionId).toBe(PARENT);
  });

  it("refuses to arm a watch whose PARENT is archived (would only ever be dropped on fire)", () => {
    sessionManager.archive(PARENT);
    const arm = () => registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD);
    expect(arm).toThrow(ServiceError);
    expect(arm).toThrow(expect.objectContaining({
      statusCode: 400, message: expect.stringContaining("Parent session is archived"),
    }));
    expect(sessionManager.getMergeWatch(CHILD)).toBeUndefined();
  });

  it("refuses to arm a watch on an archived CHILD", () => {
    sessionManager.archive(CHILD);
    expect(() => registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD)).toThrow(/Child session is archived/);
  });
});

describe("registerMergeWatch — arming again (docs/196-session-notify-on-merge)", () => {
  let sessionManager: SessionManager;
  const MERGED_PR = { prNumber: 12, prUrl: "https://github.com/o/r/pull/12", prTitle: "Step", branch: "b" };

  beforeEach(() => { sessionManager = trackParentAndChild(); });

  it("gives every armed watch its own id", () => {
    registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD);
    const first = sessionManager.getMergeWatch(CHILD)?.watchId;
    expect(first).toBeTypeOf("string");

    sessionManager.setMergeWatch(CHILD, { parentSessionId: PARENT, state: "delivered", registeredAt: "t0" });
    registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD);
    expect(sessionManager.getMergeWatch(CHILD)?.watchId).not.toBe(first);
  });

  it("an armed watch stays as it is", () => {
    registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD);
    const before = sessionManager.getMergeWatch(CHILD);
    expect(registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD)).toEqual({ childId: CHILD, state: "armed", alreadyArmed: true, noOpenPr: true, childIdle: true });
    expect(sessionManager.getMergeWatch(CHILD)).toEqual(before);
  });

  it("req 3: during a delivery it records the arm on the watch and leaves the delivery alone", () => {
    const delivering = {
      parentSessionId: PARENT, watchId: "w1", state: "merge-observed" as const, registeredAt: "t0",
      observedAt: "t1", deliveryAttempts: 1, lastAttemptAt: "t1", deliveryId: "w1:1", mergedPr: MERGED_PR,
    };
    sessionManager.setMergeWatch(CHILD, delivering);

    expect(registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD)).toEqual({
      childId: CHILD, state: "merge-observed", alreadyArmed: false, skipsPr: 12, noOpenPr: true, childIdle: true,
    });
    const queued = sessionManager.getMergeWatch(CHILD)!;
    expect(queued).toMatchObject(delivering);
    expect(queued.rearmedAt).toBeTypeOf("string");

    expect(registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD)).toMatchObject({
      state: "merge-observed", alreadyArmed: true, skipsPr: 12,
    });
    expect(sessionManager.getMergeWatch(CHILD)).toEqual(queued);
  });

  it("req 4: a new watch inherits the pull request that the parent already knows", () => {
    for (const state of ["delivered", "closed-unmerged", "delivery-failed"] as const) {
      const reportedPr = { prNumber: 12, outcome: state === "closed-unmerged" ? "closed" as const : "merged" as const };
      sessionManager.setMergeWatch(CHILD, { parentSessionId: PARENT, state, registeredAt: "t0", reportedPr });

      expect(registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD)).toEqual({
        childId: CHILD, state: "armed", alreadyArmed: false, skipsPr: 12, noOpenPr: true, childIdle: true,
      });
      expect(sessionManager.getMergeWatch(CHILD)).toMatchObject({ state: "armed", reportedPr });
    }
  });

  it("req 2: a new watch inherits the pull requests that the old one kept for it", () => {
    const kept = [13, 14].map((prNumber) => ({
      outcome: "merged" as const, prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, prTitle: "Next", branch: "b",
    }));
    sessionManager.setMergeWatch(CHILD, {
      parentSessionId: PARENT, state: "delivered", registeredAt: "t0",
      reportedPr: { prNumber: 12, outcome: "merged" }, unreportedPrs: kept,
    });
    registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD);
    expect(sessionManager.getMergeWatch(CHILD)).toMatchObject({ state: "armed", unreportedPrs: kept });
  });

  it("a watch whose delivery failed hands over its own merge in front of the ones it kept", () => {
    const later = { outcome: "merged" as const, prNumber: 13, prUrl: "https://github.com/o/r/pull/13", prTitle: "Next", branch: "b" };
    sessionManager.setMergeWatch(CHILD, {
      parentSessionId: PARENT, state: "delivery-failed", registeredAt: "t0", mergedPr: MERGED_PR, unreportedPrs: [later],
    });
    expect(registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD)).toEqual({ childId: CHILD, state: "armed", alreadyArmed: false, noOpenPr: false, childIdle: true });
    const armed = sessionManager.getMergeWatch(CHILD);
    expect(armed?.reportedPr).toBeUndefined();
    expect(armed?.unreportedPrs).toEqual([{ outcome: "merged", ...MERGED_PR }, later]);
  });

  it("a failed merge that goes in front takes the place of no PR in a full list", () => {
    const kept = Array.from({ length: 20 }, (_, i) => ({
      outcome: "closed" as const, prNumber: 13 + i, prUrl: `https://github.com/o/r/pull/${13 + i}`, prTitle: "Later", branch: "b",
    }));
    sessionManager.setMergeWatch(CHILD, {
      parentSessionId: PARENT, state: "delivery-failed", registeredAt: "t0", mergedPr: MERGED_PR, unreportedPrs: kept,
    });
    registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD);
    expect(sessionManager.getMergeWatch(CHILD)?.unreportedPrs?.map((p) => p.prNumber))
      .toEqual([12, ...kept.map((p) => p.prNumber)]);
  });

  it("logs which case an arm was", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      sessionManager.setMergeWatch(CHILD, {
        parentSessionId: PARENT, state: "merge-observed", registeredAt: "t0", mergedPr: MERGED_PR,
      });
      registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD);
      registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD);
      sessionManager.setMergeWatch(CHILD, {
        parentSessionId: PARENT, state: "delivered", registeredAt: "t0", reportedPr: { prNumber: 12, outcome: "merged" },
      });
      registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD);

      const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[merge-watch]"));
      expect(lines).toHaveLength(3);
      expect(lines[0]).toContain("before the notice about PR #12 was stored: armed for the next PR");
      expect(lines[1]).toContain("already queued");
      expect(lines[2]).toContain("PR #12 was already reported");
    } finally {
      log.mockRestore();
    }
  });
});

describe("registerMergeWatch — a resolved child (docs/196-session-notify-on-merge req 5)", () => {
  let sessionManager: SessionManager;

  function prStatus(prState: "open" | "merged"): PrStatusSummary {
    return {
      sessionId: CHILD, prNumber: 12, prUrl: "https://github.com/o/r/pull/12", prTitle: "Step", prBody: "",
      prState, baseBranch: "main", headBranch: "b", insertions: 1, deletions: 0,
      checks: { state: "none", total: 0, passed: 0, failed: 0, pending: 0 },
      mergeable: "mergeable", reviewDecision: "none", autoMergeEnabled: false,
    };
  }

  function resolveChild(): void {
    sessionManager.setPrStatus(CHILD, prStatus("merged"));
    sessionManager.markMerged(CHILD);
  }

  beforeEach(() => { sessionManager = trackParentAndChild(); });

  it("refuses with a 409 and writes nothing when its last PR was already reported", () => {
    resolveChild();
    const delivered = {
      parentSessionId: PARENT, state: "delivered" as const, registeredAt: "t0",
      reportedPr: { prNumber: 12, outcome: "merged" as const },
    };
    sessionManager.setMergeWatch(CHILD, delivered);

    let error: unknown;
    try {
      registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ResolvedChildWatchError);
    expect((error as ServiceError).statusCode).toBe(409);
    expect((error as Error).message).toContain("#12, merged");
    expect((error as Error).message).toContain("shipit session message");
    expect(sessionManager.getMergeWatch(CHILD)).toEqual(delivered);
    expect(sessionManager.armedChildWatches(PARENT)).toEqual([]);
  });

  it("refuses after the user disarmed the watch", () => {
    resolveChild();
    sessionManager.setMergeWatch(CHILD, { parentSessionId: PARENT, state: "cancelled", registeredAt: "t0" });
    expect(() => registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD)).toThrow(ResolvedChildWatchError);
    // The parent was never told of #12: the disarm only stopped it from being told.
    expect(() => registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD)).not.toThrow(/already told/);
  });

  it("arms when the parent was never told of the PR, so the arm reports it at once", () => {
    resolveChild();
    expect(registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD)).toMatchObject({ state: "armed", alreadyArmed: false });
  });

  it("arms when the ended watch kept a later PR for this arm", () => {
    resolveChild();
    sessionManager.setMergeWatch(CHILD, {
      parentSessionId: PARENT, state: "delivered", registeredAt: "t0", reportedPr: { prNumber: 11, outcome: "merged" },
      unreportedPrs: [{ outcome: "merged", prNumber: 12, prUrl: "https://github.com/o/r/pull/12", prTitle: "Step", branch: "b" }],
    });
    expect(registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD).state).toBe("armed");
  });

  it("answers an armed watch as before", () => {
    registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD);
    resolveChild();
    expect(registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD)).toMatchObject({ state: "armed", alreadyArmed: true });
  });

  it("arms on a child whose agent is working again", () => {
    resolveChild();
    sessionManager.setMergeWatch(CHILD, {
      parentSessionId: PARENT, state: "delivered", registeredAt: "t0", reportedPr: { prNumber: 12, outcome: "merged" },
    });
    const working = { get: () => ({ running: true, backgroundWorkDescriptions: [] }) as unknown as SessionRunnerInterface };
    expect(registerMergeWatch(sessionManager, working, PARENT, CHILD).state).toBe("armed");
  });

  it("arms on a child with an open PR", () => {
    sessionManager.setPrStatus(CHILD, prStatus("open"));
    expect(registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD).state).toBe("armed");
  });
});

describe("registerMergeWatch — says whether the child has an open PR and is idle", () => {
  let sessionManager: SessionManager;

  function prStatus(prState: "open" | "merged"): PrStatusSummary {
    return {
      sessionId: CHILD, prNumber: 12, prUrl: "https://github.com/o/r/pull/12", prTitle: "Step", prBody: "",
      prState, baseBranch: "main", headBranch: "b", insertions: 1, deletions: 0,
      checks: { state: "none", total: 0, passed: 0, failed: 0, pending: 0 },
      mergeable: "mergeable", reviewDecision: "none", autoMergeEnabled: false,
    };
  }
  const runners = (runner: Partial<StubRunner>) => ({
    get: () => ({ running: false, queueLength: 0, backgroundWorkDescriptions: [], ...runner }) as unknown as SessionRunnerInterface,
  });

  beforeEach(() => { sessionManager = trackParentAndChild(); });

  it("arms, and flags it, on a child that merged its PR inside its last turn and went idle", () => {
    // Merged inside the turn, so the child is not resolved and the arm is not refused.
    sessionManager.setPrStatus(CHILD, prStatus("merged"));
    sessionManager.setMergeWatch(CHILD, {
      parentSessionId: PARENT, state: "delivered", registeredAt: "t0", reportedPr: { prNumber: 12, outcome: "merged" },
    });
    expect(registerMergeWatch(sessionManager, runners({}), PARENT, CHILD)).toMatchObject({
      state: "armed", skipsPr: 12, noOpenPr: true, childIdle: true,
    });
  });

  it("an ended PR that the arm reports at once is not a wait for the next PR", () => {
    sessionManager.setPrStatus(CHILD, prStatus("merged"));
    expect(registerMergeWatch(sessionManager, runners({}), PARENT, CHILD)).toMatchObject({ noOpenPr: false, childIdle: true });
  });

  it("a child with an open PR has one", () => {
    sessionManager.setPrStatus(CHILD, prStatus("open"));
    expect(registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD)).toMatchObject({ noOpenPr: false });
  });

  it("a child with a running turn, background work or a queued turn is not idle", () => {
    for (const runner of [{ running: true }, { backgroundWorkDescriptions: ["Explore"] }, { queueLength: 1 }]) {
      sessionManager.setMergeWatch(CHILD, null);
      expect(registerMergeWatch(sessionManager, runners(runner), PARENT, CHILD)).toMatchObject({ noOpenPr: true, childIdle: false });
    }
  });
});

describe("registerMergeWatch — a child that holds its own self-watch (docs/239)", () => {
  let sessionManager: SessionManager;
  const SELF_WATCH = {
    parentSessionId: CHILD, kind: "self" as const, watchId: "w1", prNumber: 251,
    state: "armed" as const, registeredAt: "t0",
  };

  beforeEach(() => { sessionManager = trackParentAndChild(); });

  it("arms beside a live self-watch and leaves that watch as it was", () => {
    sessionManager.setSelfMergeWatch(CHILD, SELF_WATCH);

    const res = registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD);

    expect(res).toMatchObject({ childId: CHILD, state: "armed", alreadyArmed: false });
    expect(sessionManager.getMergeWatch(CHILD)).toMatchObject({ parentSessionId: PARENT, state: "armed" });
    expect(sessionManager.getSelfMergeWatch(CHILD)).toEqual(SELF_WATCH);
    expect(sessionManager.listPendingMergeWatches().map((e) => e.watch.kind ?? "parent").sort())
      .toEqual(["parent", "self"]);
  });

  it("leaves a self-watch that is mid-delivery as it was, on a first arm and on a re-arm", () => {
    const delivering = {
      ...SELF_WATCH, state: "merge-observed" as const, observedAt: "t1",
      deliveryAttempts: 1, lastAttemptAt: "t1", deliveryId: "w1:1",
    };
    sessionManager.setSelfMergeWatch(CHILD, delivering);

    registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD);
    expect(registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD).alreadyArmed).toBe(true);
    sessionManager.setMergeWatch(CHILD, {
      parentSessionId: PARENT, state: "delivered", registeredAt: "t0", deliveredAt: "t2",
    });
    expect(registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD).alreadyArmed).toBe(false);

    expect(sessionManager.getSelfMergeWatch(CHILD)).toEqual(delivering);
  });

  it("logs each arm with the [merge-watch] prefix, and names the self-watch it sits beside", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      sessionManager.setSelfMergeWatch(CHILD, SELF_WATCH);
      registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD);
      registerMergeWatch(sessionManager, NO_RUNNERS, PARENT, CHILD);
      const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[merge-watch]"));
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect(line).toContain(PARENT);
        expect(line).toContain(CHILD);
      }
      expect(lines[0]).toContain("PR #251");
    } finally {
      log.mockRestore();
    }
  });
});
