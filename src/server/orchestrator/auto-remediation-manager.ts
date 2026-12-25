import type { SessionRunnerInterface } from "./session-runner.js";
import type { RemediationArbiter } from "./auto-remediation-arbiter.js";

export type RemediationStatus = "idle" | "running" | "deferred" | "exhausted";

export interface RemediationState {
  attemptCount: number;
  lastHeadSha: string;
  status: RemediationStatus;
  lastError?: string;
  nextEligibleAt?: number;
  pendingReset?: boolean;
  settleUntil?: number;
  /** The head our own push published and the base it contains: a conflict reported for this pair is stale. */
  postPushSettledHeadSha?: string;
  postPushSettledBaseSha?: string;
  /** docs/322 — a Retry the user clicked that had to wait; the attempt stays theirs. */
  byUser?: boolean;
}

export type SignalKind = "fire" | "resolved" | "ignore";

/** docs/322 — the user asked for this attempt by hand, so a question the agent asked does not hold it. */
export interface FireOptions {
  byUser?: boolean;
}

export interface RemediationManagerConfig {
  name: string;
  maxAttempts: number;
  onChange: (sessionId: string) => void;
  getRunner: (sessionId: string) => SessionRunnerInterface | undefined;
  ensureRunner?: (sessionId: string) => Promise<SessionRunnerInterface | undefined>;
  isGlobalEnabled: () => boolean;
  isSessionEnabled?: (sessionId: string) => boolean;
  /** docs/322 — a question or a stopped run (docs/324 req 33) holds automatic work. */
  automaticTurnsHeld?: (sessionId: string) => boolean;
  now: () => number;
  arbiter?: RemediationArbiter;
}

export abstract class AutoRemediationManager<TSignal> {
  protected states = new Map<string, RemediationState>();
  protected readonly cfg: RemediationManagerConfig;

  constructor(cfg: RemediationManagerConfig) {
    this.cfg = cfg;
  }

  get(sessionId: string): RemediationState | undefined {
    return this.states.get(sessionId);
  }

  isEnabledFor(sessionId: string): boolean {
    if (!this.cfg.isGlobalEnabled()) return false;
    if (this.cfg.isSessionEnabled && !this.cfg.isSessionEnabled(sessionId)) return false;
    return true;
  }

  delete(sessionId: string): void {
    this.states.delete(sessionId);
    this.onDelete(sessionId);
  }

  protected onChange(sessionId: string): void {
    this.cfg.onChange(sessionId);
  }

  protected now(): number {
    return this.cfg.now();
  }

  protected abstract classify(signal: TSignal): SignalKind;

  protected abstract cacheSignal(sessionId: string, signal: TSignal): void;

  protected abstract cachedTriggerActive(sessionId: string): boolean;

  protected abstract rebuildSignalForIdle(sessionId: string): TSignal | undefined;

  protected signalBaseSha(_signal: TSignal): string | undefined {
    return undefined;
  }

  /** Subclasses must release the claim on every terminal path. */
  protected abstract fireAttempt(sessionId: string, signal: TSignal, attempt: number, opts: FireOptions): void;

  protected onDelete(_sessionId: string): void { /* override to clear caches */ }

  /** A failed read counts as not held, as the dispatch gate reads it. */
  protected heldForAnswer(sessionId: string): boolean {
    if (!this.cfg.automaticTurnsHeld) return false;
    try {
      return this.cfg.automaticTurnsHeld(sessionId);
    } catch (err) {
      console.error(`[${this.cfg.name}] reading the answer hold for ${sessionId} failed:`, err);
      return false;
    }
  }

  protected isStaleFire(_sessionId: string, _signal: TSignal): boolean {
    return false;
  }

  resetForUserActivity(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (!state) return;
    if (state.status === "running") {
      state.pendingReset = true;
      return;
    }
    this.clearBudget(state);
    state.status = "idle";
    this.onChange(sessionId);
  }

  protected clearBudget(state: RemediationState): void {
    state.attemptCount = 0;
    delete state.nextEligibleAt;
    delete state.lastError;
    delete state.settleUntil;
    delete state.postPushSettledHeadSha;
    delete state.postPushSettledBaseSha;
  }

  protected applyPendingReset(sessionId: string, state: RemediationState): void {
    if (!state.pendingReset) return;
    this.clearBudget(state);
    state.status = "idle";
    delete state.pendingReset;
    this.onChange(sessionId);
  }

  protected async runTransition(
    sessionId: string,
    signal: TSignal,
    headSha: string,
    opts: FireOptions = {},
  ): Promise<void> {
    this.cfg.arbiter?.observeHead(sessionId, headSha);

    const kind = this.classify(signal);
    if (kind === "ignore") {
      // A deferral belongs to the verdict on its own head; the next idle must not fire it.
      const waiting = this.states.get(sessionId);
      if (!waiting || !headSha || headSha === waiting.lastHeadSha) return;
      if (waiting.status === "deferred") {
        waiting.status = "idle";
        this.onChange(sessionId);
      }
      // Seen, so that a later return to the old head counts as a new head.
      if (headSha === waiting.postPushSettledHeadSha) waiting.lastHeadSha = headSha;
      return;
    }

    if (kind === "fire" && this.isStaleFire(sessionId, signal)) return;

    // Cache while disabled so re-enabling uses the latest signal.
    this.cacheSignal(sessionId, signal);

    if (!this.isEnabledFor(sessionId)) {
      // A resolution seen while off still ends the episode, so a resume does not inherit its exhausted
      // budget. A running attempt keeps its state for its result, and the budget resets after it.
      const state = this.states.get(sessionId);
      if (kind !== "fire" && state) {
        if (state.status === "running") {
          state.pendingReset = true;
        } else {
          this.states.delete(sessionId);
          this.onDelete(sessionId);
          this.onChange(sessionId);
        }
      }
      return;
    }

    let state = this.states.get(sessionId);
    if (!state) {
      state = { attemptCount: 0, lastHeadSha: headSha, status: "idle" };
      this.states.set(sessionId, state);
    }

    // Clear resolved state before the running/exhausted checks. Let an active turn finish.
    if (kind !== "fire") {
      this.states.delete(sessionId);
      this.onDelete(sessionId);
      this.onChange(sessionId);
      return;
    }

    if (state.status === "running") return;
    if (state.status === "exhausted") return;
    if (opts.byUser) state.byUser = true;
    const byUser = state.byUser === true;
    if (byUser) this.cfg.arbiter?.forgetActedHead(sessionId);
    const settling = state.settleUntil !== undefined && this.now() < state.settleUntil;

    // Our own push must not reset the budget while GitHub still serves a stale verdict.
    if (
      state.lastHeadSha && headSha && headSha !== state.lastHeadSha
      && headSha !== state.postPushSettledHeadSha
    ) {
      if (settling) {
        // New work gets a new budget, but GitHub can attach the old verdict to this head too.
        state.attemptCount = 0;
        delete state.lastError;
      } else {
        this.clearBudget(state);
      }
      state.status = "idle";
    }
    state.lastHeadSha = headSha;

    // A user's Retry that waited for the attempt that pushed must still fire.
    if (byUser) {
      delete state.postPushSettledHeadSha;
      delete state.postPushSettledBaseSha;
    }

    if (
      state.postPushSettledHeadSha !== undefined
      && headSha === state.postPushSettledHeadSha
    ) {
      const currentBaseSha = this.signalBaseSha(signal);
      // Inside the window another base can also be the one from before the push.
      if (settling || !currentBaseSha || currentBaseSha === state.postPushSettledBaseSha) {
        // A deferral left by a poll of the old head would re-fire on the next idle.
        if (state.status === "deferred") {
          state.status = "idle";
          this.onChange(sessionId);
        }
        return;
      }
      this.clearBudget(state);
      state.status = "idle";
      state.lastHeadSha = headSha;
    }

    if (this.cfg.arbiter?.shouldSuppress(sessionId, headSha)) {
      this.defer(sessionId, state);
      return;
    }

    if (state.attemptCount >= this.cfg.maxAttempts) {
      state.status = "exhausted";
      this.onChange(sessionId);
      return;
    }

    if (state.nextEligibleAt !== undefined && this.now() < state.nextEligibleAt) return;

    // Deferred as a running agent is, and before a runner is made: the idle that ends the
    // user's reply re-fires it.
    if (!byUser && this.heldForAnswer(sessionId)) {
      this.defer(sessionId, state);
      return;
    }

    let runner = this.cfg.getRunner(sessionId);
    if (!runner && this.cfg.ensureRunner) runner = await this.cfg.ensureRunner(sessionId);
    if (!runner) {
      this.defer(sessionId, state);
      return;
    }
    if (runner.running) {
      // verifyRunningState can synchronously emit idle and re-enter; set deferred first.
      const wasDeferred = state.status === "deferred";
      state.status = "deferred";
      if (!wasDeferred) this.onChange(sessionId);
      const stillRunning = await runner.verifyRunningState();
      if (stillRunning) return;
      // The idle handler may already have fired the attempt.
      return;
    }
    // Again past the awaits: a turn can have ended on a question meanwhile, or the user paused.
    if (!byUser && this.heldForAnswer(sessionId)) {
      this.defer(sessionId, state);
      return;
    }
    if (!this.isEnabledFor(sessionId)) return;
    // A resolution polled during the awaits ended this episode.
    if (this.states.get(sessionId) !== state) return;

    if (!this.tryClaim(sessionId, headSha)) {
      this.defer(sessionId, state);
      return;
    }
    state.status = "running";
    delete state.byUser;
    this.onChange(sessionId);
    this.fireAttempt(sessionId, signal, state.attemptCount + 1, { byUser });
  }

  async onRunnerIdle(sessionId: string): Promise<void> {
    const state = this.states.get(sessionId);
    if (state?.status !== "deferred") return;
    if (!this.cfg.isGlobalEnabled()) return;
    if (this.cfg.isSessionEnabled && !this.cfg.isSessionEnabled(sessionId)) return;

    if (!this.cachedTriggerActive(sessionId)) {
      state.status = "idle";
      this.onChange(sessionId);
      return;
    }

    // Before the budget check: after a push that landed, a full budget is not a failure.
    if (this.cfg.arbiter?.shouldSuppress(sessionId, state.lastHeadSha)) return;
    if (state.attemptCount >= this.cfg.maxAttempts) {
      state.status = "exhausted";
      this.onChange(sessionId);
      return;
    }
    if (state.nextEligibleAt !== undefined && this.now() < state.nextEligibleAt) return;
    if (state.byUser !== true && this.heldForAnswer(sessionId)) return;

    let runner = this.cfg.getRunner(sessionId);
    if (!runner && this.cfg.ensureRunner) runner = await this.cfg.ensureRunner(sessionId);
    if (!runner) return;
    if (runner.running) {
      const stillRunning = await runner.verifyRunningState();
      if (stillRunning) return;
    }

    if (this.cfg.arbiter?.shouldSuppress(sessionId, state.lastHeadSha)) return;
    const byUser = state.byUser === true;
    if (!byUser && this.heldForAnswer(sessionId)) return;
    if (!this.isEnabledFor(sessionId)) return;
    if (this.states.get(sessionId) !== state) return;

    const signal = this.rebuildSignalForIdle(sessionId);
    if (!signal) return;
    if (this.isStaleFire(sessionId, signal)) return;

    if (!this.tryClaim(sessionId, state.lastHeadSha)) return;
    state.status = "running";
    delete state.byUser;
    this.onChange(sessionId);
    this.fireAttempt(sessionId, signal, state.attemptCount + 1, { byUser });
  }

  protected defer(sessionId: string, state: RemediationState): void {
    if (state.status !== "deferred") {
      state.status = "deferred";
      this.onChange(sessionId);
    }
  }

  protected tryClaim(sessionId: string, headSha: string): boolean {
    if (!this.cfg.arbiter) return true;
    return this.cfg.arbiter.claim(sessionId, headSha, this.cfg.name);
  }

  protected releaseClaim(sessionId: string, opts: { pushed: boolean }): void {
    this.cfg.arbiter?.release(sessionId, this.cfg.name, opts);
  }
}
