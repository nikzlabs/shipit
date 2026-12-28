// docs/354-session-timers

export type ArmedItemKind = "timer" | "self-merge" | "child-merge" | "auto-merge";

/** One thing that the agent armed in a session, as the box above the input lists it. Never stored. */
export interface ArmedItem {
  /** Names this one arming: a later one of the same kind has another id. */
  id: string;
  kind: ArmedItemKind;
  title: string;
  /** What happens, in grey beside the title. Absent for a timer, whose detail is its time. */
  detail?: string;
  armedAt: string;
  dueAt?: string;
  note?: string;
  pr?: { number: number; title?: string; url?: string };
  /** The child session whose pull request is watched. */
  session?: { id: string; title: string };
  /** A child watch whose child has no open pull request: nothing fires until it opens one. */
  nextPr?: true;
}

export type TimerEnd = "fired" | "disarmed" | "cancelled";

export interface TimerCard {
  timerId: string;
  note: string;
  dueAt: string;
  createdAt: string;
  /** Absent while the timer can still wake the session. */
  ended?: TimerEnd;
  endedAt?: string;
}
