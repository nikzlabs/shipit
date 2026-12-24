import type { SessionTimer, SessionTimerStore } from "./session-timer-store.js";
import type { SessionRunnerInterface } from "./session-runner.js";
import type { TurnOutcome } from "./turn-settlement.js";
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

/**
 * docs/354-session-timers — tells an agent that a timer is due: with a line in its running turn,
 * or with a turn. Only the agent's `shipit timer read` ends the timer, so what this class keeps
 * in memory is a convenience, and a restart loses nothing.
 */
export class TimerRunner {
  /** The timers that the turn running now was told of (req 11), by session. */
  private readonly told = new Map<string, Set<string>>();
  private readonly starting = new Set<string>();
  /** Sessions whose running turn was started here: it spaces the next one from its end. */
  private readonly ownTurns = new Set<string>();
  private interval: ReturnType<typeof setInterval> | null = null;
  private passing = false;
  private stopped = false;

  constructor(private readonly deps: TimerRunnerDeps) {}

  start(opts: { interval: boolean }): void {
    void this.runPass();
    if (!opts.interval || this.interval) return;
    this.interval = setInterval(() => void this.runPass(), TIMER_PASS_INTERVAL_MS);
    this.interval.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
  }

  async runPass(): Promise<void> {
    if (this.stopped) return;
    let due: string[];
    try {
      due = this.deps.timers.sessionsDue(new Date());
    } catch (err) {
      console.error("[timers] could not read the due timers:", err);
      return;
    }
    const isLive = (sessionId: string): boolean => liveRunnerOf(this.deps, sessionId) !== undefined;
    const toBoot = due.filter((sessionId) => !isLive(sessionId));
    await Promise.all(due.filter(isLive).map((sessionId) => this.tell(sessionId)));
    // One container start at a time, also after a long time down. A pass can outlast the interval.
    if (this.passing) return;
    this.passing = true;
    try {
      for (const sessionId of toBoot) await this.tell(sessionId);
    } finally {
      this.passing = false;
    }
  }

  onRunnerIdle(sessionId: string): void {
    this.told.delete(sessionId);
    if (this.ownTurns.delete(sessionId)) this.pauseAfterUnread(sessionId);
    void this.tell(sessionId);
  }

  /** Never throws: the timer stays due, and a later trigger tells again. */
  async tell(sessionId: string): Promise<void> {
    if (this.stopped) return;
    try {
      await this.tellDue(sessionId);
    } catch (err) {
      console.error(`[timers] telling ${sessionId} about its due timers failed:`, err);
    }
  }

  private async tellDue(sessionId: string): Promise<void> {
    const { timers, sessionManager } = this.deps;
    const due = timers.due(sessionId, new Date());
    if (due.length === 0) return;
    const session = sessionManager.get(sessionId);
    // Req 17 — a question that waits holds the timer, and so does a scheduled run that was stopped.
    if (!session || session.userArchived || sessionManager.automaticTurnsHeld(sessionId)) return;

    const live = liveRunnerOf(this.deps, sessionId);
    if (live?.running) {
      this.steer(live, due);
      return;
    }
    // The start would be refused; the end of that work is an idle signal, or the next pass comes.
    if (live && (live.sessionHold || live.mergeHold || live.turnCommitPending)) return;
    if (this.starting.has(sessionId)) return;
    const now = new Date();
    if (due.every((timer) => isPaused(timer, now))) return;

    this.starting.add(sessionId);
    try {
      if (await this.unseenTurnRuns(sessionId, live)) return;
      await this.startTurn(sessionId);
    } finally {
      this.starting.delete(sessionId);
    }
  }

  private async startTurn(sessionId: string): Promise<void> {
    const { timers, sessionManager } = this.deps;
    const session = sessionManager.get(sessionId);
    const due = timers.due(sessionId, new Date());
    if (!session || due.length === 0) return;
    for (const timer of due) {
      const toldCount = timer.toldCount + 1;
      timers.setRetry(timer.id, new Date(Date.now() + retryPauseMs(toldCount)).toISOString(), toldCount);
    }
    const handle = await wakeSessionWithTurn(this.deps, session, {
      text: this.lineFor(due),
      activity: "A timer is due…",
      startOrRefuse: { automatic: true },
      stillWanted: () => timers.due(sessionId, new Date()).length > 0,
      onSettled: (outcome) => this.noteQuotaRefusal(due, outcome),
    });
    if (handle.admitted === "started") {
      this.told.set(sessionId, new Set(due.map((timer) => timer.id)));
      this.ownTurns.add(sessionId);
      console.log(`[timers] started a turn on ${sessionId} for ${due.length} due timer(s)`);
      return;
    }
    // Nothing ran, so nothing is to be spaced: something else took the session first.
    for (const timer of due) timers.setRetry(timer.id, timer.retryAt ?? null, timer.toldCount);
  }

  private steer(live: SessionRunnerInterface, due: SessionTimer[]): void {
    const { sessionId } = live;
    // ShipIt's own step: its process ends with it, and it must do no other work.
    if (live.sessionHold) return;
    if (!this.deps.liveSteering() || !getAgentCapabilities(live.agentId)?.supportsSteering) return;
    const told = this.told.get(sessionId) ?? new Set<string>();
    const untold = due.filter((timer) => !told.has(timer.id));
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
    if (handle.admitted !== "steered") return;
    this.told.set(sessionId, new Set([...told, ...untold.map((timer) => timer.id)]));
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
        if (timer.toldCount === 0) continue;
        const next = now.getTime() + retryPauseMs(timer.toldCount);
        if (timer.retryAt && Date.parse(timer.retryAt) >= next) continue;
        this.deps.timers.setRetry(timer.id, new Date(next).toISOString(), timer.toldCount);
      }
    } catch (err) {
      console.error(`[timers] spacing the due timers of ${sessionId} failed:`, err);
    }
  }

  /** No credential could run the turn: with a reset that the provider named, the next one waits for it. */
  private noteQuotaRefusal(due: SessionTimer[], outcome: TurnOutcome): void {
    const resets = outcome.quotaRefused?.resetsAt ?? [];
    if (!resets.some((at) => at !== null)) return;
    const until = new Date(quotaWaitUntil(resets, 1, Date.now())).toISOString();
    for (const timer of due) this.deps.timers.setRetry(timer.id, until, timer.toldCount + 1);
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
