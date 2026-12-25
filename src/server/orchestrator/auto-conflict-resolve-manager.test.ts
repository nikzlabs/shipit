import { describe, it, expect, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import {
  AutoConflictResolveManager,
  AUTO_RESOLVE_COOLDOWN_MS,
  AUTO_RESOLVE_DEFERRED_COOLDOWN_MS,
  AUTO_RESOLVE_SETTLE_MS,
  AUTO_RESOLVE_BACKGROUND_WORK_COOLDOWN_MS,
  AUTO_RESOLVE_DEFER_BACKGROUND_WORK,
  MAX_AUTO_RESOLVE_ATTEMPTS,
  type AutoResolveResult,
  type RebaseAndResolveCb,
} from "./auto-conflict-resolve-manager.js";
import { RemediationArbiter } from "./auto-remediation-arbiter.js";
import type { PrStatusSummary } from "../shared/types/github-types.js";
import type { SessionRunnerInterface } from "./session-runner.js";

type RunnerStub = EventEmitter & {
  running: boolean;
  verifyRunningState: () => Promise<boolean>;
  emitMessage: (msg: unknown) => void;
  emitted: unknown[];
  onVerify?: () => Promise<boolean> | boolean;
  backgroundWorkDescriptions: string[];
  getAgent: () => unknown;
  setBackgroundWork: (descriptions: string[]) => void;
};

function makeRunner(running = false): RunnerStub {
  const r = new EventEmitter() as RunnerStub;
  r.running = running;
  r.emitted = [];
  r.emitMessage = (msg: unknown) => { r.emitted.push(msg); };
  r.verifyRunningState = async () => {
    if (r.onVerify) return await r.onVerify();
    return r.running;
  };
  // Background work only counts while a resident process holds it — mirror that here,
  // or the stub reports work in flight for a session with no agent at all.
  let agent: unknown = null;
  r.backgroundWorkDescriptions = [];
  r.getAgent = () => agent;
  r.setBackgroundWork = (descriptions: string[]) => {
    agent = descriptions.length > 0 ? { resident: true } : null;
    r.backgroundWorkDescriptions = descriptions;
  };
  return r;
}

function makeSummary(opts: Partial<PrStatusSummary> & { mergeable: PrStatusSummary["mergeable"] }): PrStatusSummary {
  return {
    sessionId: "s1",
    prNumber: 1,
    prUrl: "https://github.com/o/r/pull/1",
    prTitle: "test",
    prBody: "",
    prState: "open",
    baseBranch: "main",
    headBranch: "feat",
    insertions: 0,
    deletions: 0,
    checks: { state: "pending", total: 0, passed: 0, failed: 0, pending: 0 },
    reviewDecision: "none",
    autoMergeEnabled: false,
    ...opts,
  };
}

interface Fixture {
  manager: AutoConflictResolveManager;
  readonly runner: RunnerStub | undefined;
  setRunner: (r: RunnerStub | undefined) => void;
  setEnabled: (v: boolean) => void;
  setPaused: (v: boolean) => void;
  changes: string[];
  cb: RecordingCb;
  advance: (ms: number) => void;
}

interface RecordingCb extends RebaseAndResolveCb {
  calls: { sessionId: string; baseBranch: string; attempt: number }[];
  readonly count: number;
}

function recordingCb(
  outcome: (sessionId: string, baseBranch: string, attempt: number) => Promise<AutoResolveResult> | AutoResolveResult,
): RecordingCb {
  const calls: { sessionId: string; baseBranch: string; attempt: number }[] = [];
  let counter = 0;
  const cb: RebaseAndResolveCb = async (sessionId, baseBranch) => {
    counter++;
    calls.push({ sessionId, baseBranch, attempt: counter });
    return await outcome(sessionId, baseBranch, counter);
  };
  (cb as RecordingCb).calls = calls;
  Object.defineProperty(cb, "count", { get: () => counter });
  return cb as RecordingCb;
}

const PUSHED: AutoResolveResult = {
  outcome: "success", forcePushed: true, pushedHeadSha: "sha2", pushedBaseSha: "base1", didWork: true,
};

function makeFixture(opts?: {
  arbiter?: RemediationArbiter;
  enabled?: boolean;
  cb?: RecordingCb;
  paused?: boolean;
  ensureRunner?: () => Promise<RunnerStub | undefined>;
}): Fixture {
  let time = 1_000_000;
  let enabled = opts?.enabled ?? true;
  let paused = opts?.paused ?? false;
  let runner: RunnerStub | undefined = makeRunner(false);
  const changes: string[] = [];
  const cb = opts?.cb ?? recordingCb(() => PUSHED);
  const manager = new AutoConflictResolveManager(
    (id) => changes.push(id),
    (() => runner as unknown as SessionRunnerInterface | undefined),
    () => enabled,
    cb,
    () => time,
    opts?.arbiter,
    opts?.ensureRunner as ((id: string) => Promise<SessionRunnerInterface | undefined>) | undefined,
    undefined,
    () => !paused,
  );
  return {
    manager,
    get runner() { return runner; },
    setRunner: (r) => { runner = r; },
    setEnabled: (v) => { enabled = v; },
    setPaused: (v) => { paused = v; },
    changes,
    cb,
    advance: (ms) => { time += ms; },
  } as Fixture;
}

async function tick(): Promise<void> {
  await new Promise((r) => setImmediate(r));
}

describe("AutoConflictResolveManager", () => {
  let fx: Fixture;
  beforeEach(() => { fx = makeFixture(); });

  it("1. fires once on first conflicting poll when idle + enabled", async () => {
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.cb.calls).toEqual([{ sessionId: "s1", baseBranch: "main", attempt: 1 }]);
  });

  it("2. additional conflicting polls do NOT re-fire while running", async () => {
    fx = makeFixture({ cb: recordingCb(() => new Promise(() => { /* never resolve */ })) });
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.cb.count).toBe(1);
    expect(fx.manager.get("s1")?.status).toBe("running");
  });

  it("3. agent running → deferred, callback does NOT fire", async () => {
    const runner = makeRunner(true);
    fx.setRunner(runner);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    expect(fx.cb.count).toBe(0);
    expect(fx.manager.get("s1")?.status).toBe("deferred");
  });

  it("3. no runner → deferred, callback does NOT fire", async () => {
    fx.setRunner(undefined);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    expect(fx.cb.count).toBe(0);
    expect(fx.manager.get("s1")?.status).toBe("deferred");
  });

  it("4. onRunnerIdle with sticky conflict from deferred fires the callback", async () => {
    const runner = makeRunner(true);
    fx.setRunner(runner);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    expect(fx.cb.count).toBe(0);
    runner.running = false;
    await fx.manager.onRunnerIdle("s1");
    expect(fx.cb.count).toBe(1);
  });

  it("docs/338 — does NOT fire while the session is paused, and fires on the next poll once resumed", async () => {
    fx = makeFixture({ paused: true });
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.cb.count).toBe(0);
    expect(fx.manager.get("s1")).toBeUndefined();

    fx.setPaused(false);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.cb.count).toBe(1);
  });

  it("docs/338 — a pause while the runner is being made starts nothing and costs no cooldown", async () => {
    const runner = makeRunner(false);
    fx = makeFixture({
      ensureRunner: () => {
        fx.setPaused(true);
        return Promise.resolve(runner);
      },
    });
    fx.setRunner(undefined);
    const conflicting = () =>
      fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");

    await conflicting();
    await tick();
    expect(fx.cb.count).toBe(0);
    expect(fx.manager.get("s1")?.status).not.toBe("running");
    expect(fx.manager.get("s1")?.nextEligibleAt).toBeUndefined();

    fx.setRunner(runner);
    fx.setPaused(false);
    await conflicting();
    await tick();
    expect(fx.cb.count).toBe(1);
  });

  it("docs/338 req 5 — a conflict resolved while paused ends an exhausted episode, so a resume can fire", async () => {
    fx = makeFixture({ cb: recordingCb(() => ({ outcome: "error", lastError: "boom", didWork: true })) });
    const poll = (mergeable: PrStatusSummary["mergeable"]) =>
      fx.manager.handleTransition("s1", makeSummary({ mergeable }), "main", "sha1");
    for (let i = 0; i < 3; i++) {
      await poll("conflicting");
      await tick();
      fx.advance(AUTO_RESOLVE_COOLDOWN_MS + 1);
    }
    await poll("conflicting");
    expect(fx.manager.get("s1")?.status).toBe("exhausted");

    fx.setPaused(true);
    await poll("mergeable");
    expect(fx.manager.get("s1")).toBeUndefined();

    fx.setPaused(false);
    await poll("conflicting");
    await tick();
    expect(fx.cb.count).toBe(4);
  });

  it("docs/338 — a resolution seen while paused leaves a running attempt's state for its own result", async () => {
    let settle!: (r: AutoResolveResult) => void;
    fx = makeFixture({ cb: recordingCb(() => new Promise((resolve) => { settle = resolve; })) });
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.manager.get("s1")?.status).toBe("running");

    fx.setPaused(true);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "mergeable" }), "main", "sha1");
    expect(fx.manager.get("s1")?.status).toBe("running");

    settle({ outcome: "error", lastError: "boom", didWork: true });
    await tick();
    expect(fx.cb.count).toBe(1);
    expect(fx.manager.get("s1")).toMatchObject({ status: "idle", attemptCount: 0 });
  });

  it("docs/338 req 5 — a last attempt that ends after a paused resolution does not leave the session exhausted", async () => {
    let settle!: (r: AutoResolveResult) => void;
    let calls = 0;
    fx = makeFixture({
      cb: recordingCb(() => {
        calls++;
        return calls < MAX_AUTO_RESOLVE_ATTEMPTS
          ? { outcome: "error", lastError: "boom", didWork: true }
          : new Promise((resolve) => { settle = resolve; });
      }),
    });
    const poll = (mergeable: PrStatusSummary["mergeable"]) =>
      fx.manager.handleTransition("s1", makeSummary({ mergeable }), "main", "sha1");
    for (let i = 0; i < MAX_AUTO_RESOLVE_ATTEMPTS; i++) {
      await poll("conflicting");
      await tick();
      fx.advance(AUTO_RESOLVE_COOLDOWN_MS + 1);
    }
    expect(fx.manager.get("s1")?.status).toBe("running");

    fx.setPaused(true);
    await poll("mergeable");
    settle({ outcome: "error", lastError: "boom", didWork: true });
    await tick();
    expect(fx.manager.get("s1")?.status).not.toBe("exhausted");

    fx.setPaused(false);
    await poll("conflicting");
    await tick();
    expect(fx.cb.count).toBe(MAX_AUTO_RESOLVE_ATTEMPTS + 1);
  });

  it("a resolution polled while the runner is being made stops the stale transition", async () => {
    const runner = makeRunner(false);
    let release!: () => void;
    fx = makeFixture({
      ensureRunner: () => new Promise((resolve) => { release = () => resolve(runner); }),
    });
    fx.setRunner(undefined);

    const stale = fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "mergeable" }), "main", "sha1");
    release();
    await stale;
    await tick();
    expect(fx.cb.count).toBe(0);
  });

  it("docs/338 — a deferred attempt does not fire on idle once the session is paused", async () => {
    const runner = makeRunner(true);
    fx.setRunner(runner);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    expect(fx.manager.get("s1")?.status).toBe("deferred");

    fx.setPaused(true);
    runner.running = false;
    await fx.manager.onRunnerIdle("s1");
    expect(fx.cb.count).toBe(0);
  });

  it("5. onRunnerIdle after conflict resolved (mergeable in cache) does NOT fire", async () => {
    const runner = makeRunner(true);
    fx.setRunner(runner);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "mergeable" }), "main", "sha1");
    runner.running = false;
    await fx.manager.onRunnerIdle("s1");
    expect(fx.cb.count).toBe(0);
  });

  it("6. UNKNOWN polls do not touch cache or fire", async () => {
    fx = makeFixture({ cb: recordingCb(() => new Promise(() => { /* never resolves */ })) });
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    expect(fx.cb.count).toBe(1);
    expect(fx.manager.getLastKnownMergeable("s1")).toBe("conflicting");
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "unknown" }), "main", "sha1");
    expect(fx.manager.getLastKnownMergeable("s1")).toBe("conflicting");
    expect(fx.cb.count).toBe(1);
  });

  it("7. head SHA change resets attempt counter", async () => {
    fx = makeFixture({ cb: recordingCb(() => ({ outcome: "error", lastError: "boom", didWork: true })) });
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.manager.get("s1")?.attemptCount).toBe(1);
    fx.advance(AUTO_RESOLVE_COOLDOWN_MS + 1);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha2");
    await tick();
    expect(fx.manager.get("s1")?.attemptCount).toBe(1);
    expect(fx.manager.get("s1")?.lastHeadSha).toBe("sha2");
  });

  it("8. three errored attempts → exhausted; subsequent polls do not fire", async () => {
    fx = makeFixture({ cb: recordingCb(() => ({ outcome: "error", lastError: "boom", didWork: true })) });
    for (let i = 0; i < MAX_AUTO_RESOLVE_ATTEMPTS; i++) {
      await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
      await tick();
      fx.advance(AUTO_RESOLVE_COOLDOWN_MS + 1);
    }
    expect(fx.cb.count).toBe(MAX_AUTO_RESOLVE_ATTEMPTS);
    expect(fx.manager.get("s1")?.status).toBe("exhausted");
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.cb.count).toBe(MAX_AUTO_RESOLVE_ATTEMPTS);
  });

  it("9. cooldown blocks then expires — sticky conflict re-fires without edge transition", async () => {
    fx = makeFixture({ cb: recordingCb(() => ({ outcome: "error", lastError: "boom", didWork: true })) });
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.cb.count).toBe(1);
    fx.advance(AUTO_RESOLVE_COOLDOWN_MS - 1);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.cb.count).toBe(1);
    fx.advance(2);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.cb.count).toBe(2);
  });

  it("10. setting flipped off while running → in-flight writeBack runs, subsequent polls early-return", async () => {
    let resolveCb: (r: AutoResolveResult) => void = () => { /* set below */ };
    fx = makeFixture({ cb: recordingCb(() => new Promise<AutoResolveResult>((r) => { resolveCb = r; })) });
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    expect(fx.cb.count).toBe(1);
    fx.setEnabled(false);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    expect(fx.cb.count).toBe(1);
    resolveCb(PUSHED);
    await tick();
    expect(fx.manager.get("s1")?.status).toBe("idle");
    expect(fx.manager.get("s1")?.attemptCount).toBe(1);
  });

  it("11. resetForUserActivity clears budget; next poll fires immediately", async () => {
    fx = makeFixture({ cb: recordingCb(() => ({ outcome: "error", lastError: "boom", didWork: true })) });
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    fx.advance(AUTO_RESOLVE_COOLDOWN_MS + 1);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.cb.count).toBe(2);
    fx.manager.resetForUserActivity("s1");
    expect(fx.manager.get("s1")?.attemptCount).toBe(0);
    expect(fx.manager.get("s1")?.nextEligibleAt).toBeUndefined();
    expect(fx.manager.get("s1")?.lastError).toBeUndefined();
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.cb.count).toBe(3);
  });

  it("12. delete clears both maps; later transitions behave first-seen", async () => {
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.manager.get("s1")).toBeDefined();
    fx.manager.delete("s1");
    expect(fx.manager.get("s1")).toBeUndefined();
    expect(fx.manager.getLastKnownMergeable("s1")).toBeUndefined();
  });

  it("13. deferred writeBack leaves attemptCount unchanged", async () => {
    fx = makeFixture({ cb: recordingCb(() => ({ outcome: "deferred", lastError: "dirty_tree", didWork: false })) });
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.manager.get("s1")?.attemptCount).toBe(0);
    expect(fx.manager.get("s1")?.status).toBe("deferred");
    expect(fx.manager.get("s1")?.nextEligibleAt).toBeDefined();
  });

  it("14. success with forcePushed=false records lease cooldown, status idle, no exhaustion", async () => {
    fx = makeFixture({ cb: recordingCb(() => ({ outcome: "success", forcePushed: false, didWork: true })) });
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    const s = fx.manager.get("s1")!;
    expect(s.attemptCount).toBe(1);
    expect(s.status).toBe("idle");
    expect(s.lastError).toBe("force_push_failed");
    expect(s.nextEligibleAt).toBeDefined();
    const emit = fx.runner!.emitted.find((m: unknown) => (m as { type?: string }).type === "auto_resolve_result") as { outcome: string; forcePushed?: boolean };
    expect(emit?.outcome).toBe("success");
    expect(emit?.forcePushed).toBe(false);
  });

  it("15. exhausted envelope carries lastError", async () => {
    fx = makeFixture({ cb: recordingCb(() => ({ outcome: "error", lastError: "boom", didWork: true })) });
    for (let i = 0; i < MAX_AUTO_RESOLVE_ATTEMPTS; i++) {
      await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
      await tick();
      fx.advance(AUTO_RESOLVE_COOLDOWN_MS + 1);
    }
    const emits = fx.runner!.emitted.filter((m: unknown) => (m as { type?: string }).type === "auto_resolve_result") as { outcome: string; lastError?: string; attempt: number }[];
    const exhausted = emits.find((e) => e.outcome === "exhausted");
    expect(exhausted).toBeDefined();
    expect(exhausted?.lastError).toBe("boom");
    expect(exhausted?.attempt).toBe(MAX_AUTO_RESOLVE_ATTEMPTS);
  });

  it("16. lastKnownMergeable is cached while disabled; first-enable poll fires correctly", async () => {
    fx.setEnabled(false);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    expect(fx.manager.getLastKnownMergeable("s1")).toBe("conflicting");
    expect(fx.cb.count).toBe(0);
    expect(fx.manager.get("s1")).toBeUndefined();
    fx.setEnabled(true);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.cb.count).toBe(1);
  });

  it("17. toggle off then on preserves cooldown across the toggle", async () => {
    fx = makeFixture({ cb: recordingCb(() => ({ outcome: "error", lastError: "boom", didWork: true })) });
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.manager.get("s1")?.nextEligibleAt).toBeDefined();
    fx.setEnabled(false);
    fx.setEnabled(true);
    fx.advance(AUTO_RESOLVE_COOLDOWN_MS - 1);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.cb.count).toBe(1);
  });

  it("18. cache snapshot read happens before cache write (regression for earlier algorithm bug)", async () => {
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "mergeable" }), "main", "sha1");
    expect(fx.manager.getLastKnownMergeable("s1")).toBeUndefined();
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.manager.getLastKnownMergeable("s1")).toBe("conflicting");
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    expect(fx.manager.getLastKnownMergeable("s1")).toBe("conflicting");
  });

  it("re-entrancy guard: verifyRunningState synchronously emits idle → callback fires exactly once", async () => {
    const runner = makeRunner(true);
    runner.onVerify = () => {
      runner.running = false;
      runner.emit("idle");
      return false;
    };
    fx.setRunner(runner);
    runner.on("idle", () => { void fx.manager.onRunnerIdle("s1"); });
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.cb.count).toBe(1);
  });

  describe("every announced attempt ends the banner it opened", () => {
    const types = () => fx.runner!.emitted.map((m) => (m as { type: string }).type);

    it("an identical deferral repeated on every retry is terminated every time", async () => {
      fx = makeFixture({ cb: recordingCb(() => ({ outcome: "deferred", lastError: "dirty_tree", didWork: false })) });
      for (let i = 0; i < 3; i++) {
        await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
        await tick();
        expect(types().at(-1)).toBe("auto_resolve_result");
        fx.advance(AUTO_RESOLVE_DEFERRED_COOLDOWN_MS + 1);
      }
      expect(types()).toEqual([
        "auto_resolve_started", "auto_resolve_result",
        "auto_resolve_started", "auto_resolve_result",
        "auto_resolve_started", "auto_resolve_result",
      ]);
    });

    it("is terminated when the PR stopped conflicting while the attempt ran", async () => {
      let resolveCb: (r: AutoResolveResult) => void = () => { /* set below */ };
      fx = makeFixture({ cb: recordingCb(() => new Promise<AutoResolveResult>((r) => { resolveCb = r; })) });
      await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
      await fx.manager.handleTransition("s1", makeSummary({ mergeable: "mergeable" }), "main", "sha1");
      expect(fx.manager.get("s1")).toBeUndefined();
      resolveCb({ outcome: "deferred", lastError: "dirty_tree", didWork: false });
      await tick();
      expect(types()).toEqual(["auto_resolve_started", "auto_resolve_result"]);
    });

    it("is terminated when the setting was switched off while the attempt ran", async () => {
      let resolveCb: (r: AutoResolveResult) => void = () => { /* set below */ };
      fx = makeFixture({ cb: recordingCb(() => new Promise<AutoResolveResult>((r) => { resolveCb = r; })) });
      await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
      fx.setEnabled(false);
      resolveCb({ outcome: "error", lastError: "boom", didWork: true });
      await tick();
      expect(types()).toEqual(["auto_resolve_started", "auto_resolve_result"]);
    });

    it("adds nothing when the flow already ended the banner with rebase_complete", async () => {
      fx = makeFixture({ cb: recordingCb(() => ({ outcome: "deferred", didWork: false, suppressEmit: true })) });
      await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
      await tick();
      expect(types()).toEqual(["auto_resolve_started"]);
    });
  });

  it("settle: a successful force-push opens a settle window (settleUntil + cooldown set)", async () => {
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    const s = fx.manager.get("s1")!;
    expect(s.attemptCount).toBe(1);
    expect(s.status).toBe("idle");
    expect(s.settleUntil).toBeDefined();
    expect(s.nextEligibleAt).toBe(s.settleUntil);
  });

  it("settle: stale `conflicting` on the freshly-pushed SHA does NOT re-fire within the window (budget preserved)", async () => {
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.cb.count).toBe(1);
    fx.advance(AUTO_RESOLVE_SETTLE_MS - 1);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha2");
    await tick();
    expect(fx.cb.count).toBe(1);
    expect(fx.manager.get("s1")?.attemptCount).toBe(1);
    expect(fx.manager.get("s1")?.lastHeadSha).toBe("sha2");
  });

  it("settle: verdict that recomputes to mergeable within the window drops state (no spin)", async () => {
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    fx.advance(1000);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "mergeable" }), "main", "sha2");
    expect(fx.manager.get("s1")).toBeUndefined();
    expect(fx.cb.count).toBe(1);
  });

  it("settle: stale conflicting on the pushed head stays suppressed after the window", async () => {
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1", "base1");
    await tick();
    expect(fx.cb.count).toBe(1);
    fx.advance(AUTO_RESOLVE_SETTLE_MS - 1);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha2", "base1");
    await tick();
    expect(fx.cb.count).toBe(1);
    fx.advance(2);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha2", "base1");
    await tick();
    expect(fx.cb.count).toBe(1);
    expect(fx.manager.get("s1")?.attemptCount).toBe(1);
  });

  it("settle: a pushed head can retry when the base branch moved", async () => {
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1", "base1");
    await tick();
    expect(fx.cb.count).toBe(1);
    fx.advance(AUTO_RESOLVE_SETTLE_MS - 1);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha2", "base1");
    await tick();
    expect(fx.cb.count).toBe(1);
    fx.advance(2);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha2", "base2");
    await tick();
    expect(fx.cb.count).toBe(2);
  });

  it("settle: a genuinely-new external head outside the window still resets the budget", async () => {
    fx = makeFixture({ cb: recordingCb(() => ({ outcome: "error", lastError: "boom", didWork: true })) });
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.manager.get("s1")?.attemptCount).toBe(1);
    expect(fx.manager.get("s1")?.settleUntil).toBeUndefined();
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha2");
    await tick();
    expect(fx.manager.get("s1")?.attemptCount).toBe(1);
    expect(fx.manager.get("s1")?.lastHeadSha).toBe("sha2");
  });

  it("settle: another person's push inside the window is not taken for ours", async () => {
    let result: AutoResolveResult = { outcome: "error", lastError: "boom", didWork: true };
    fx = makeFixture({ cb: recordingCb(() => result) });
    const poll = (head: string) =>
      fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", head, "base1");
    for (let i = 1; i <= MAX_AUTO_RESOLVE_ATTEMPTS; i++) {
      if (i === MAX_AUTO_RESOLVE_ATTEMPTS) result = PUSHED;
      await poll("sha1");
      await tick();
      if (i < MAX_AUTO_RESOLVE_ATTEMPTS) fx.advance(AUTO_RESOLVE_COOLDOWN_MS + 1);
    }
    expect(fx.cb.count).toBe(MAX_AUTO_RESOLVE_ATTEMPTS);

    await poll("sha-theirs");
    await tick();
    expect(fx.cb.count).toBe(MAX_AUTO_RESOLVE_ATTEMPTS);
    fx.advance(AUTO_RESOLVE_SETTLE_MS + 1);
    await poll("sha-theirs");
    await tick();
    expect(fx.cb.count).toBe(MAX_AUTO_RESOLVE_ATTEMPTS + 1);
    expect(fx.manager.get("s1")?.attemptCount).toBe(1);
  });

  it("settle: a base that moved before the first poll of the pushed head is not taken for the settled one", async () => {
    const poll = (head: string, base: string) =>
      fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", head, base);
    await poll("sha1", "base1");
    await tick();
    await poll("sha2", "base2");
    await tick();
    expect(fx.cb.count).toBe(1);
    fx.advance(AUTO_RESOLVE_SETTLE_MS + 1);
    await poll("sha2", "base2");
    await tick();
    expect(fx.cb.count).toBe(2);
  });

  it("settle: a poll that still reports the base from before the push does not re-fire", async () => {
    const poll = (head: string, base: string) =>
      fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", head, base);
    await poll("sha1", "base0");
    await tick();
    await poll("sha2", "base0");
    await tick();
    fx.advance(AUTO_RESOLVE_SETTLE_MS + 1);
    await poll("sha2", "base1");
    await tick();
    expect(fx.cb.count).toBe(1);
    expect(fx.manager.get("s1")?.attemptCount).toBe(1);
  });

  it("settle: without a known base the pushed head is not suppressed for ever", async () => {
    fx = makeFixture({ cb: recordingCb(() => ({ ...PUSHED, pushedBaseSha: null })) });
    const poll = () =>
      fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha2", "base2");
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1", "base1");
    await tick();
    await poll();
    fx.advance(AUTO_RESOLVE_SETTLE_MS + 1);
    await poll();
    await tick();
    expect(fx.cb.count).toBe(2);
  });

  it("settle: the pushed head is known as ours when its first poll comes after the window", async () => {
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1", "base1");
    await tick();
    fx.advance(AUTO_RESOLVE_SETTLE_MS + 1);
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha2", "base1");
    await tick();
    expect(fx.cb.count).toBe(1);
    expect(fx.manager.get("s1")?.attemptCount).toBe(1);
  });

  describe("a branch restored to the commit an attempt started from", () => {
    const poll = (mergeable: "conflicting" | "mergeable" | "unknown", head: string, byUser = false) =>
      fx.manager.handleTransition("s1", makeSummary({ mergeable }), "main", head, "base1", { byUser });

    beforeEach(async () => {
      fx = makeFixture({ arbiter: new RemediationArbiter() });
      await poll("conflicting", "sha1");
      await tick();
      expect(fx.cb.count).toBe(1);
    });

    it.each(["mergeable", "unknown", "conflicting"] as const)(
      "is resolved again after the pushed head was polled as %s", async (verdict) => {
        await poll(verdict, "sha2");
        fx.advance(AUTO_RESOLVE_SETTLE_MS + 1);
        await poll("conflicting", "sha1");
        await tick();
        expect(fx.cb.count).toBe(2);
      },
    );

    it("is resolved again when the pushed head was polled only before the attempt was written back", async () => {
      let finish: (r: AutoResolveResult) => void = () => { /* set below */ };
      fx = makeFixture({
        arbiter: new RemediationArbiter(),
        cb: recordingCb(() => new Promise<AutoResolveResult>((resolve) => { finish = resolve; })),
      });
      await poll("conflicting", "sha1");
      await poll("conflicting", "sha2");
      finish(PUSHED);
      await tick();
      fx.advance(AUTO_RESOLVE_SETTLE_MS + 1);
      await poll("conflicting", "sha1");
      await tick();
      expect(fx.cb.count).toBe(2);
    });

    it("does not fire on idle from the old verdict once the pushed head is polled as unknown", async () => {
      await poll("conflicting", "sha1");
      fx.advance(AUTO_RESOLVE_SETTLE_MS + 1);
      await poll("conflicting", "sha1");
      expect(fx.manager.get("s1")?.status).toBe("deferred");
      await poll("unknown", "sha2");
      await fx.manager.onRunnerIdle("s1");
      await tick();
      expect(fx.cb.count).toBe(1);
    });

    it("does not report a third successful attempt as exhausted on idle", async () => {
      let result: AutoResolveResult = { outcome: "error", lastError: "boom", didWork: true };
      fx = makeFixture({ arbiter: new RemediationArbiter(), cb: recordingCb(() => result) });
      for (let i = 1; i <= MAX_AUTO_RESOLVE_ATTEMPTS; i++) {
        if (i === MAX_AUTO_RESOLVE_ATTEMPTS) result = PUSHED;
        await poll("conflicting", "sha1");
        await tick();
        fx.advance(AUTO_RESOLVE_COOLDOWN_MS + 1);
      }
      await poll("conflicting", "sha1");
      await fx.manager.onRunnerIdle("s1");
      expect(fx.manager.get("s1")?.status).toBe("deferred");
      await poll("conflicting", "sha-theirs");
      await tick();
      expect(fx.cb.count).toBe(MAX_AUTO_RESOLVE_ATTEMPTS + 1);
    });

    it("gets a new budget when the third attempt pushed and its head was polled only as unknown", async () => {
      let result: AutoResolveResult = { outcome: "error", lastError: "boom", didWork: true };
      fx = makeFixture({ arbiter: new RemediationArbiter(), cb: recordingCb(() => result) });
      for (let i = 1; i <= MAX_AUTO_RESOLVE_ATTEMPTS; i++) {
        if (i === MAX_AUTO_RESOLVE_ATTEMPTS) result = PUSHED;
        await poll("conflicting", "sha1");
        await tick();
        fx.advance(AUTO_RESOLVE_COOLDOWN_MS + 1);
      }
      await poll("unknown", "sha2");
      await poll("conflicting", "sha1");
      await tick();
      expect(fx.cb.count).toBe(MAX_AUTO_RESOLVE_ATTEMPTS + 1);
      expect(fx.manager.get("s1")?.attemptCount).toBe(1);
    });

    it("fires for a Retry that waited for the attempt that pushed, when only the old head is polled", async () => {
      let finish: (r: AutoResolveResult) => void = () => { /* set below */ };
      fx = makeFixture({
        arbiter: new RemediationArbiter(),
        cb: recordingCb(() => new Promise<AutoResolveResult>((resolve) => { finish = resolve; })),
      });
      await poll("conflicting", "sha1");
      await poll("mergeable", "sha1");
      await poll("conflicting", "sha1");
      await poll("conflicting", "sha1", true);
      finish(PUSHED);
      await tick();
      fx.advance(AUTO_RESOLVE_SETTLE_MS + 1);
      await poll("conflicting", "sha1");
      await tick();
      expect(fx.cb.count).toBe(2);
    });

    it("fires for a Retry even when no poll saw the pushed head", async () => {
      fx.advance(AUTO_RESOLVE_SETTLE_MS + 1);
      await poll("conflicting", "sha1");
      await tick();
      expect(fx.cb.count).toBe(1);
      fx.manager.resetForUserActivity("s1");
      await poll("conflicting", "sha1", true);
      await tick();
      expect(fx.cb.count).toBe(2);
    });
  });

  it("settle: resetForUserActivity clears the settle window", async () => {
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(fx.manager.get("s1")?.settleUntil).toBeDefined();
    fx.manager.resetForUserActivity("s1");
    expect(fx.manager.get("s1")?.settleUntil).toBeUndefined();
    expect(fx.manager.get("s1")?.nextEligibleAt).toBeUndefined();
    expect(fx.manager.get("s1")?.attemptCount).toBe(0);
  });

  // nikzlabs/shipit#2751: a session whose resident agent held a background poll loop retried
  // the resolution 55 times in 68 minutes on the transient deferred cooldown.
  describe("nikzlabs/shipit#2751: a refusal that is not transient", () => {
    function backgroundWorkFixture(): Fixture {
      return makeFixture({
        cb: recordingCb(() => ({
          outcome: "deferred",
          lastError: AUTO_RESOLVE_DEFER_BACKGROUND_WORK,
          didWork: false,
        })),
      });
    }

    it("does not retry on the transient deferred cooldown", async () => {
      fx = backgroundWorkFixture();
      fx.runner!.setBackgroundWork(["npm test"]);
      await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
      await tick();
      expect(fx.cb.count).toBe(1);

      // The cadence that produced 55 attempts: one poll per deferred cooldown.
      const step = AUTO_RESOLVE_DEFERRED_COOLDOWN_MS + 1;
      let elapsed = 0;
      for (; elapsed + step < AUTO_RESOLVE_BACKGROUND_WORK_COOLDOWN_MS; elapsed += step) {
        fx.advance(step);
        await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
        await tick();
      }
      // Guard the guard: a window this loop cannot reach into would prove nothing.
      expect(elapsed).toBeGreaterThan(AUTO_RESOLVE_DEFERRED_COOLDOWN_MS * 10);
      expect(fx.cb.count).toBe(1);
    });

    it("retries once the long cooldown expires — the wait is a rate bound, not a surrender", async () => {
      fx = backgroundWorkFixture();
      fx.runner!.setBackgroundWork(["npm test"]);
      await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
      await tick();
      fx.advance(AUTO_RESOLVE_BACKGROUND_WORK_COOLDOWN_MS + 1);
      await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
      await tick();
      expect(fx.cb.count).toBe(2);
    });

    it("an idle runner whose background work has cleared retries at once", async () => {
      fx = backgroundWorkFixture();
      const runner = fx.runner!;
      runner.setBackgroundWork(["npm test"]);
      await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
      await tick();
      expect(fx.cb.count).toBe(1);

      runner.setBackgroundWork([]);
      await fx.manager.onRunnerIdle("s1");
      await tick();
      expect(fx.cb.count).toBe(2);
    });

    it("an idle runner still holding the work waits out the cooldown", async () => {
      fx = backgroundWorkFixture();
      fx.runner!.setBackgroundWork(["npm test"]);
      await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
      await tick();

      await fx.manager.onRunnerIdle("s1");
      await tick();
      expect(fx.cb.count).toBe(1);
      expect(fx.manager.get("s1")?.nextEligibleAt).toBeDefined();
    });

    // The reason is per-attempt, but state.lastError is sticky: a later deferral that
    // carries no reason must not inherit this one's exemption from the cooldown.
    it("hands the cooldown back after the next attempt defers for another reason", async () => {
      fx = makeFixture({
        cb: recordingCb((_sessionId, _baseBranch, attempt) => (attempt === 1
          ? { outcome: "deferred", lastError: AUTO_RESOLVE_DEFER_BACKGROUND_WORK, didWork: false }
          : { outcome: "deferred", didWork: false })),
      });
      const runner = fx.runner!;
      runner.setBackgroundWork(["npm test"]);
      await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
      await tick();

      runner.setBackgroundWork([]);
      await fx.manager.onRunnerIdle("s1");
      await tick();
      expect(fx.cb.count).toBe(2);

      await fx.manager.onRunnerIdle("s1");
      await tick();
      expect(fx.cb.count).toBe(2);
      expect(fx.manager.get("s1")?.nextEligibleAt).toBeDefined();
    });

    it("leaves an ordinary deferral on the transient cooldown", async () => {
      fx = makeFixture({ cb: recordingCb(() => ({ outcome: "deferred", lastError: "dirty_tree", didWork: false })) });
      await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
      await tick();
      fx.advance(AUTO_RESOLVE_DEFERRED_COOLDOWN_MS + 1);
      await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
      await tick();
      expect(fx.cb.count).toBe(2);
    });
  });

  it("pendingReset: writeBack landing after a reset gives the user a fresh budget", async () => {
    let resolveCb: (r: AutoResolveResult) => void = () => { /* set below */ };
    fx = makeFixture({ cb: recordingCb(() => new Promise<AutoResolveResult>((r) => { resolveCb = r; })) });
    await fx.manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    expect(fx.manager.get("s1")?.status).toBe("running");
    fx.manager.resetForUserActivity("s1");
    expect(fx.manager.get("s1")?.pendingReset).toBe(true);
    expect(fx.manager.get("s1")?.status).toBe("running");
    resolveCb({ outcome: "error", lastError: "boom", didWork: true });
    await tick();
    expect(fx.manager.get("s1")?.attemptCount).toBe(0);
    expect(fx.manager.get("s1")?.status).toBe("idle");
    expect(fx.manager.get("s1")?.lastError).toBeUndefined();
    expect(fx.manager.get("s1")?.pendingReset).toBeUndefined();
  });
});

describe("AutoConflictResolveManager — a question holds it (docs/322)", () => {
  function heldManager() {
    const state = { awaiting: true };
    const runner = makeRunner(false);
    const received: { byUser?: boolean }[] = [];
    const cb: RebaseAndResolveCb = async (_s, _b, opts) => {
      received.push(opts ?? {});
      return PUSHED;
    };
    const manager = new AutoConflictResolveManager(
      () => {},
      () => runner as unknown as SessionRunnerInterface,
      () => true,
      cb,
      () => 1_000_000,
      undefined,
      undefined,
      () => state.awaiting,
    );
    return { manager, state, received };
  }

  it("defers the automatic attempt while the agent waits for an answer", async () => {
    const { manager, received } = heldManager();
    await manager.handleTransition("s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1");
    await tick();
    expect(received).toEqual([]);
    expect(manager.get("s1")?.status).toBe("deferred");
  });

  it("a Retry that had to wait for a running turn is still the user's when it fires (req 6)", async () => {
    const state = { awaiting: false };
    const runner = makeRunner(true);
    const received: { byUser?: boolean }[] = [];
    const manager = new AutoConflictResolveManager(
      () => {},
      () => runner as unknown as SessionRunnerInterface,
      () => true,
      async (_s, _b, opts) => {
        received.push(opts ?? {});
        return PUSHED;
      },
      () => 1_000_000,
      undefined,
      undefined,
      () => state.awaiting,
    );

    await manager.handleTransition(
      "s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1", undefined, { byUser: true },
    );
    await tick();
    expect(manager.get("s1")?.status).toBe("deferred");

    // The running turn ends on a question; the Retry is still the user's work.
    state.awaiting = true;
    runner.running = false;
    await manager.onRunnerIdle("s1");
    await tick();
    expect(received).toEqual([{ byUser: true }]);
  });

  it("a Retry the user clicks is not held, and the flow is told it is theirs (req 6)", async () => {
    const { manager, received } = heldManager();
    await manager.handleTransition(
      "s1", makeSummary({ mergeable: "conflicting" }), "main", "sha1", undefined, { byUser: true },
    );
    await tick();
    expect(received).toEqual([{ byUser: true }]);
  });
});
