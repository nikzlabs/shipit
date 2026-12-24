import type { SessionManager } from "../sessions.js";
import type { SessionTimer, SessionTimerStore } from "../session-timer-store.js";
import type { DisarmNoticeStore } from "../disarm-notice.js";
import { endTimerCard, showTimerCard, type TimerCardDeps } from "../timer-card.js";
import { ServiceError } from "./types.js";
import { formatTimerTime, resolveTimerTime, type TimerTimeRequest } from "./timer-time.js";

export interface SessionTimersDeps extends TimerCardDeps {
  timers: SessionTimerStore;
  disarmNotices: DisarmNoticeStore;
  sessionManager: SessionManager;
}

export interface TimerView {
  id: string;
  note: string;
  dueAt: string;
  /** `dueAt` as text, with the zone it is given in. */
  due: string;
}

export interface TimerNoteView extends TimerView {
  /** How late the note reaches the agent, once that is worth saying (req 16). */
  late?: string;
}

/** Under this it counts as on time: the runner looks every 30 seconds, and a container has to start. */
export const TIMER_LATE_AFTER_MS = 2 * 60_000;

function viewOf(timer: SessionTimer, timeZone: string | undefined): TimerView {
  return { id: timer.id, note: timer.note, dueAt: timer.dueAt, due: formatTimerTime(timer.dueAt, timeZone) };
}

function describeSpan(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  const [d, h, m] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60), minutes % 60];
  return [d && `${d} d`, h && `${h} h`, m && !d && `${m} min`].filter(Boolean).join(" ");
}

/** When the timer woke its agent. An agent can read the note much later in that turn, or before it is told. */
function firedAt(timer: SessionTimer, readAt: Date): Date {
  return timer.toldAt ? new Date(timer.toldAt) : readAt;
}

function noteView(timer: SessionTimer, readAt: Date, timeZone: string | undefined): TimerNoteView {
  const lateMs = firedAt(timer, readAt).getTime() - Date.parse(timer.dueAt);
  return {
    ...viewOf(timer, timeZone),
    ...(lateMs >= TIMER_LATE_AFTER_MS ? { late: describeSpan(lateMs) } : {}),
  };
}

function requireSession(deps: Pick<SessionTimersDeps, "sessionManager">, sessionId: string): void {
  const session = deps.sessionManager.get(sessionId);
  if (!session) throw new ServiceError(404, "Session not found");
  if (session.userArchived) throw new ServiceError(400, "This session is archived.");
}

export function setSessionTimer(
  deps: SessionTimersDeps,
  sessionId: string,
  request: TimerTimeRequest & { note?: unknown },
  now = new Date(),
): TimerView {
  requireSession(deps, sessionId);
  const note = typeof request.note === "string" ? request.note.trim() : "";
  if (!note) {
    throw new ServiceError(400, "A note is required: when the timer is due, it is all that you get to continue from.");
  }
  const { dueAt, timeZone } = resolveTimerTime(request, deps.timers.getUserTimeZone(), now);
  const timer = deps.timers.add(sessionId, { dueAt, note });
  showTimerCard(deps, sessionId, { timerId: timer.id, note, dueAt: timer.dueAt, createdAt: timer.createdAt });
  console.log(`[timers] ${sessionId} set timer ${timer.id}, due at ${timer.dueAt}`);
  return viewOf(timer, timeZone);
}

export function listSessionTimers(deps: SessionTimersDeps, sessionId: string): TimerView[] {
  requireSession(deps, sessionId);
  const zone = deps.timers.getUserTimeZone();
  return deps.timers.armed(sessionId).map((timer) => viewOf(timer, zone));
}

export type ReadTimersResult =
  | { timers: TimerNoteView[] }
  /** The notes wait for the user's reply too (req 17), so that this turn cannot use them up. */
  | { timers: []; waiting: number };

/** The read is what ends a due timer. With `all`, the notes that were read before, and nothing changes. */
export function readSessionTimers(
  deps: SessionTimersDeps,
  sessionId: string,
  opts: { all?: boolean } = {},
  now = new Date(),
): ReadTimersResult {
  requireSession(deps, sessionId);
  const zone = deps.timers.getUserTimeZone();
  if (opts.all) {
    return { timers: deps.timers.read(sessionId).map((timer) => noteView(timer, new Date(timer.readAt), zone)) };
  }
  if (deps.sessionManager.automaticTurnsHeld(sessionId)) {
    const waiting = deps.timers.due(sessionId, now).length;
    return waiting > 0 ? { timers: [], waiting } : { timers: [] };
  }
  const taken = deps.timers.takeDue(sessionId, now);
  for (const timer of taken) endTimerCard(deps, sessionId, timer.id, "fired", firedAt(timer, now));
  return { timers: taken.map((timer) => noteView(timer, now, zone)) };
}

export function cancelSessionTimer(deps: SessionTimersDeps, sessionId: string, timerId: string): TimerView {
  requireSession(deps, sessionId);
  const timer = deps.timers.remove(sessionId, timerId);
  if (!timer) throw new ServiceError(404, `No armed timer "${timerId}" in this session. \`shipit timer list\` shows them.`);
  endTimerCard(deps, sessionId, timerId, "cancelled");
  console.log(`[timers] the agent of ${sessionId} cancelled timer ${timerId}`);
  return viewOf(timer, deps.timers.getUserTimeZone());
}

/** Req 7, req 20 — the user's disarm. False when the timer is not armed any more. */
export function disarmSessionTimer(deps: SessionTimersDeps, sessionId: string, timerId: string): boolean {
  const timer = deps.timers.remove(sessionId, timerId, (t) => {
    deps.disarmNotices.add(
      sessionId,
      `timer ${t.id}, for ${formatTimerTime(t.dueAt, deps.timers.getUserTimeZone())}: "${timerTitle(t.note)}"`,
    );
  });
  if (!timer) return false;
  endTimerCard(deps, sessionId, timerId, "disarmed");
  return true;
}

/** Req 18 — archiving a session disarms its timers, in the archive's own transaction. */
export function disarmAllSessionTimers(deps: SessionTimersDeps, sessionId: string): void {
  for (const timer of deps.timers.armed(sessionId)) disarmSessionTimer(deps, sessionId, timer.id);
}

/** The first sentence of the note: a timer has no name of its own. */
export function timerTitle(note: string): string {
  const line = note.split("\n").map((l) => l.replace(/^[#>*\-\s]+/, "").trim()).find((l) => l.length > 0) ?? note.trim();
  const sentence = /^.*?[.!?](?=\s)/.exec(line)?.[0] ?? line;
  return sentence.replace(/\.$/, "");
}
