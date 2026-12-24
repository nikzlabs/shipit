import type { SessionTimer, SessionTimerStore } from "./session-timer-store.js";
import type { SessionRunnerInterface } from "./session-runner.js";
import type { TurnOutcome } from "./turn-settlement.js";
import { currentTurnPhase } from "./turn-stop-request.js";
import { liveRunnerOf, wakeSessionWithTurn, type WakeSessionDeps } from "./wake-session.js";
import { prepareDispatch } from "./prepared-dispatch.js";
import { getAgentCapabilities } from "../shared/agent-registry.js";
import { fillPromptTokens, loadPrompt } from "./load-prompt.js";
import { formatTimerTime } from "./services/timer-time.js";
import { quotaWaitUntil } from "./quota-wait.js";

const TIMER_DUE = loadPrompt(import.meta.url, "./prompts/timer-due.md").trim();

export const TIMER_PASS_INTERVAL_MS = 30_000;
const MIN_RETRY_MS = 60_000;
const MAX_RETRY_MS = 60 * 60_000;

export interface TimerRunnerDeps extends WakeSessionDeps {
  timers: SessionTimerStore;
  /** `advanced.liveSteering`: with it off, no harness takes a message into a running turn. */
  liveSteering: () => boolean;
  /**
   * After a restart, a session whose worker no probe reached can still run a turn that no runner
   * shows. A new turn would end that one.
   */
  probeUnseenTurn?: (sessionId: string) => Promise<boolean>;
}

/** The pause after the `toldCount`th turn that did not get its agent to read the note. */
function retryPauseMs(toldCount: number): number {
  return Math.min(MIN_RETRY_MS * 2 ** Math.max(0, toldCount - 1), MAX_RETRY_MS);
}

/** A turn was started for it, and the pause after that one is not over. */
function isPaused(timer: SessionTimer, now: Date): boolean {
  return timer.retryAt !== undefined && Date.parse(timer.retryAt) > now.getTime();
}

/** A queued turn can follow with no idle moment between, so the runner does not name the turn. */
function turnOf(live: SessionRunnerInterface): object {
  return currentTurnPhase(live) ?? live;
}

/**
 * docs/354-session-timers — tells an agent that a timer is due: with a line in its running turn,
 * or with a turn. Only the agent's `shipit timer read` ends the timer, so what this class keeps
 * in memory is a convenience, and a restart loses nothing.
 */
export class TimerRunner {
  /** The timers that a turn was told of (req 11), by the turn. */
  private readonly told = new WeakMap<object, Set<string>>();
  private readonly starting = new Set<string>();
  /** Sessions whose turn was started here and has not ended: the next one is spaced from its end. */
  private readonly ownTurns = new Set<string>();
  private interval: ReturnType<typeof setInterval> | null = null;
  private nextDue: { at: number; timeout: ReturnType<typeof setTimeout> } | null = null;
  /** Sessions with no container that have a due timer. They start one after the other. */
  private readonly toBoot = new Set<string>();
  private booting = false;
  /** From `start` to `stop`: outside that, the agent of a turn could not call back. */
  private active = false;

  constructor(private readonly deps: TimerRunnerDeps) {}

  start(opts: { interval: boolean }): void {
    this.active = true;
    if (opts.interval && !this.interval) {
      this.interval = setInterval(() => void this.runPass(), TIMER_PASS_INTERVAL_MS);
      this.interval.unref?.();
    }
    void this.runPass();
  }

  stop(): void {
    this.active = false;
    if (this.interval) clearInterval(this.interval);
    if (this.nextDue) clearTimeout(this.nextDue.timeout);
    this.interval = null;
    this.nextDue = null;
    this.toBoot.clear();
  }

  /** A timer was set or ended, so the next due time can be another one. */
  onTimersChanged(): void {
    if (this.active) this.passAtNextDue(new Date());
  }

  /**
   * A turn can end between a timer's time and the next pass, and the timer belongs in that turn
   * (req 11). One timeout for all sessions; a time further away than the next pass is left to that one.
   */
  private passAtNextDue(now: Date): void {
    const next = this.interval ? this.deps.timers.nextDueAfter(now) : null;
    if (!next) return;
    const at = Date.parse(next);
    if (at - now.getTime() > TIMER_PASS_INTERVAL_MS) return;
    // An earlier one stays, also when its time is over already and only the event loop is late.
    if (this.nextDue && this.nextDue.at <= at) return;
    if (this.nextDue) clearTimeout(this.nextDue.timeout);
    const timeout = setTimeout(() => {
      this.nextDue = null;
      void this.runPass();
    }, at - now.getTime());
    timeout.unref?.();
    this.nextDue = { at, timeout };
  }

  async runPass(): Promise<void> {
    if (!this.active) return;
    let due: string[];
    try {
      const now = new Date();
      due = this.deps.timers.sessionsDue(now);
      this.passAtNextDue(now);
    } catch (err) {
      console.error("[timers] could not read the due timers:", err);
      return;
    }
    const isLive = (sessionId: string): boolean => liveRunnerOf(this.deps, sessionId) !== undefined;
    for (const sessionId of due) if (!isLive(sessionId)) this.toBoot.add(sessionId);
    await Promise.all(due.filter(isLive).map((sessionId) => this.tell(sessionId)));
    // A start can outlast the interval; the loop below takes what later passes add.
    if (this.booting) return;
    this.booting = true;
    try {
      for (const sessionId of this.toBoot) {
        this.toBoot.delete(sessionId);
        await this.tell(sessionId);
      }
    } finally {
      this.booting = false;
    }
  }

  onRunnerIdle(sessionId: string): void {
    if (!this.active) return;
    if (this.ownTurns.delete(sessionId)) this.pauseAfterUnread(sessionId);
    void this.tell(sessionId, { turnEnded: true });
  }

  /** Never throws: the timer stays due, and a later trigger tells again. */
  async tell(sessionId: string, opts: { turnEnded?: boolean } = {}): Promise<void> {
    if (!this.active) return;
    try {
      await this.tellDue(sessionId, opts);
    } catch (err) {
      console.error(`[timers] telling ${sessionId} about its due timers failed:`, err);
    }
  }

  private async tellDue(sessionId: string, opts: { turnEnded?: boolean }): Promise<void> {
    const { timers } = this.deps;
    const due = timers.due(sessionId, new Date());
    if (due.length === 0 || !this.mayWake(sessionId)) return;

    const live = liveRunnerOf(this.deps, sessionId);
    if (live?.running) {
      this.steer(live, due);
      return;
    }
    // The start would be refused; the end of that work is an idle signal, or the next pass comes.
    if (live && (live.sessionHold || live.mergeHold || live.turnCommitPending)) return;
    // The turn that ended has not signalled its end yet, which spaces the next start.
    if (live?.postTurnWorkInFlight && !opts.turnEnded) return;
    if (this.starting.has(sessionId)) return;
    const now = new Date();
    const wanting = new Set(due.filter((timer) => !isPaused(timer, now)).map((timer) => timer.id));
    if (wanting.size === 0) return;

    this.starting.add(sessionId);
    try {
      if (await this.unseenTurnRuns(sessionId, live)) this.steerInstead(sessionId);
      else await this.startTurn(sessionId, wanting);
    } finally {
      this.starting.delete(sessionId);
    }
  }

  /** Req 17 — a question that waits holds the timer, and so does a scheduled run that was stopped. */
  private mayWake(sessionId: string): boolean {
    const { sessionManager } = this.deps;
    const session = sessionManager.get(sessionId);
    return this.active && !!session && !session.userArchived
      && !sessionManager.isArchiving(sessionId) && !sessionManager.automaticTurnsHeld(sessionId);
  }

  /** `wanting` are the timers that ask for this turn; one that waits its pause only comes along. */
  private async startTurn(sessionId: string, wanting: ReadonlySet<string>): Promise<void> {
    const { timers, sessionManager } = this.deps;
    const stillWanted = (): boolean =>
      this.mayWake(sessionId) && timers.due(sessionId, new Date()).some((timer) => wanting.has(timer.id));
    const session = sessionManager.get(sessionId);
    if (!session || !stillWanted()) return;
    const due = timers.due(sessionId, new Date());
    for (const timer of due) this.pauseUntil(timer, Date.now() + retryPauseMs(timer.toldCount + 1), timer.toldCount + 1);
    const handle = await wakeSessionWithTurn(this.deps, session, {
      text: this.lineFor(due),
      activity: "A timer is due…",
      startOrRefuse: { automatic: true },
      stillWanted,
      onSettled: (outcome) => this.noteQuotaRefusal(due, outcome),
    });
    if (handle.admitted === "started") {
      this.noteTold(liveRunnerOf(this.deps, sessionId), due);
      this.ownTurns.add(sessionId);
      console.log(`[timers] started a turn on ${sessionId} for ${due.length} due timer(s)`);
      return;
    }
    // Nothing ran, so nothing is to be spaced.
    for (const timer of due) timers.setRetry(timer.id, timer.retryAt ?? null, timer.toldCount);
    this.steerInstead(sessionId);
  }

  /** A turn took the session while the start was prepared; it can take the line. */
  private steerInstead(sessionId: string): void {
    const live = liveRunnerOf(this.deps, sessionId);
    if (live?.running && this.mayWake(sessionId)) this.steer(live, this.deps.timers.due(sessionId, new Date()));
  }

  private steer(live: SessionRunnerInterface, due: SessionTimer[]): void {
    // ShipIt's own step: its process ends with it, and it must do no other work.
    if (live.sessionHold) return;
    // Read here too, or each pass of a long turn would log a refusal.
    if (!this.deps.liveSteering() || !getAgentCapabilities(live.agentId)?.supportsSteering) return;
    const told = this.told.get(turnOf(live));
    const untold = due.filter((timer) => !told?.has(timer.id));
    if (untold.length === 0) return;
    const handle = live.dispatch(
      prepareDispatch({
        text: this.lineFor(untold),
        agentInterface: undefined,
        execution: undefined,
        activity: undefined,
        images: undefined,
        files: undefined,
        uploads: undefined,
        // The running turn keeps its mode: a steer applies the mode of what it carries.
        permissionMode: live.appliedPermissionMode,
        postTurn: undefined,
        automatic: true,
        heldId: undefined,
        onTurnComplete: undefined,
        deliveryId: undefined,
        dictated: undefined,
        resetMergedBranch: undefined,
        compactContext: undefined,
        silent: undefined,
        // A lost steer is dropped, not queued: a queued one could outlive a disarm.
        bestEffortSteer: true,
      }),
      { whenBusy: "steer-or-refuse" },
    );
    if (handle.admitted === "steered") this.noteTold(live, untold);
  }

  private noteTold(live: SessionRunnerInterface | undefined, timers: readonly SessionTimer[]): void {
    const ids = timers.map((timer) => timer.id);
    if (live) this.told.set(turnOf(live), new Set([...this.told.get(turnOf(live)) ?? [], ...ids]));
    this.deps.timers.noteTold(ids, new Date());
  }

  private lineFor(due: SessionTimer[]): string {
    const zone = this.deps.timers.getUserTimeZone();
    const times = due.map((timer) => formatTimerTime(timer.dueAt, zone));
    return fillPromptTokens(TIMER_DUE, due.length === 1
      ? { WHICH: `Your timer for ${times[0]} is`, NOTE: "your note" }
      : { WHICH: `${due.length} of your timers (for ${times.join(", ")}) are`, NOTE: "your notes" });
  }

  /** The turn that was started for them ended, and they are unread: the pause runs from here. */
  private pauseAfterUnread(sessionId: string): void {
    try {
      const now = new Date();
      for (const timer of this.deps.timers.due(sessionId, now)) {
        if (timer.toldCount > 0) this.pauseUntil(timer, now.getTime() + retryPauseMs(timer.toldCount), timer.toldCount);
      }
    } catch (err) {
      console.error(`[timers] spacing the due timers of ${sessionId} failed:`, err);
    }
  }

  /** A pause that is longer already, such as one for a quota reset, stays. */
  private pauseUntil(timer: SessionTimer, at: number, toldCount: number): void {
    const { timers } = this.deps;
    const retryAt = timers.armed(timer.sessionId).find((t) => t.id === timer.id)?.retryAt;
    timers.setRetry(timer.id, new Date(Math.max(at, retryAt ? Date.parse(retryAt) : 0)).toISOString(), toldCount);
  }

  /** No credential could run the turn: with a reset that the provider named, the next one waits for it. */
  private noteQuotaRefusal(due: SessionTimer[], outcome: TurnOutcome): void {
    const resets = outcome.quotaRefused?.resetsAt ?? [];
    if (!resets.some((at) => at !== null)) return;
    const until = quotaWaitUntil(resets, 1, Date.now());
    for (const timer of due) this.pauseUntil(timer, until, timer.toldCount + 1);
  }

  private async unseenTurnRuns(sessionId: string, live: SessionRunnerInterface | undefined): Promise<boolean> {
    if (!live) return (await this.deps.probeUnseenTurn?.(sessionId)) ?? false;
    try {
      return (await live.hasTurnInFlight?.()) ?? false;
    } catch {
      // The start that follows fails against a worker that does not answer, and waits its pause.
      return false;
    }
  }
}
