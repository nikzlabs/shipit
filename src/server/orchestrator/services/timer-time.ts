import { formatInZone, nextRuns, normalizeTimeZone, timingProblem } from "../../shared/schedule-timing.js";
import { ServiceError } from "./types.js";

export interface TimerTimeRequest {
  in?: unknown;
  at?: unknown;
  timeZone?: unknown;
}

const UNIT_MS = { d: 24 * 60 * 60_000, h: 60 * 60_000, m: 60_000 } as const;
const DURATION = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?$/;
const LOCAL_TIME = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::00)?$/;
const TIME_WITH_OFFSET = /^(\d{4}-\d{2}-\d{2})[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

const refuse = (message: string): never => {
  throw new ServiceError(400, message);
};

/** Stored and compared as text, which needs a four-digit year. */
function storable(date: Date): boolean {
  return !Number.isNaN(date.getTime()) && date.getUTCFullYear() <= 9999;
}

function afterDuration(text: string, now: Date): Date {
  const match = DURATION.exec(text);
  if (!match || !text) return refuse(`"${text}" is not a duration. Give days, hours and minutes, such as 45m, 2h or 1d12h.`);
  const [days, hours, minutes] = match.slice(1).map((part) => Number(part ?? 0));
  const ms = days * UNIT_MS.d + hours * UNIT_MS.h + minutes * UNIT_MS.m;
  if (ms <= 0) return refuse("The duration must be longer than zero.");
  const due = new Date(now.getTime() + ms);
  if (!storable(due)) return refuse(`"${text}" is too far away.`);
  return due;
}

/**
 * docs/354-session-timers — when a timer is due, and the zone its times are shown in. A time
 * without a zone is the user's: the container runs in UTC, so its agent cannot know theirs.
 */
export function resolveTimerTime(
  request: TimerTimeRequest,
  userTimeZone: string | undefined,
  now: Date,
): { dueAt: Date; timeZone: string } {
  const text = (value: unknown): string | undefined => (typeof value === "string" ? value.trim() : undefined);
  const duration = text(request.in);
  const at = text(request.at);
  const namedZone = text(request.timeZone);
  if ((duration === undefined) === (at === undefined)) return refuse("Give either a duration (--in) or a time (--at).");
  if (duration !== undefined) {
    if (namedZone !== undefined) return refuse("--time-zone goes with --at only.");
    return { dueAt: afterDuration(duration, now), timeZone: userTimeZone ?? "UTC" };
  }
  const when = at ?? "";
  const withOffset = TIME_WITH_OFFSET.exec(when);
  if (withOffset) {
    if (namedZone !== undefined) return refuse(`"${when}" names its offset already, so leave --time-zone out.`);
    const dueAt = new Date(when.replace(" ", "T"));
    // Date rolls February 30 over into March.
    const day = new Date(`${withOffset[1]}T00:00:00Z`);
    const realDay = !Number.isNaN(day.getTime()) && day.toISOString().startsWith(withOffset[1]);
    if (!realDay || Number.isNaN(dueAt.getTime())) return refuse(`"${when}" is not a time.`);
    if (!storable(dueAt)) return refuse(`"${when}" is too far away.`);
    if (dueAt <= now) return refuse(`${when} has already passed. It is ${now.toISOString()} now.`);
    return { dueAt, timeZone: userTimeZone ?? "UTC" };
  }
  const local = LOCAL_TIME.exec(when);
  if (!local) {
    return refuse(`"${when}" is not a time. Give it as "2026-12-25 09:00", or with an offset as 2026-12-25T09:00+01:00.`);
  }
  const zone = namedZone ?? userTimeZone;
  if (zone === undefined) {
    return refuse(
      "ShipIt does not know the user's time zone yet. Name one with --time-zone, such as Europe/Berlin or UTC, "
      + "or use --in.",
    );
  }
  const timeZone = normalizeTimeZone(zone);
  if (!timeZone) return refuse(`Unknown time zone "${zone}". Use an IANA name such as Europe/Berlin.`);
  const timing = { kind: "once" as const, date: local[1], hour: Number(local[2]), minute: Number(local[3]) };
  const problem = timingProblem(timing, timeZone, now);
  if (problem) return refuse(`${problem} It is ${formatInZone(now, timeZone)} there now.`);
  const [dueAt] = nextRuns(timing, timeZone, 1, now);
  return { dueAt, timeZone };
}

export function formatTimerTime(at: string, timeZone: string | undefined): string {
  const zone = timeZone ?? "UTC";
  return `${formatInZone(new Date(at), zone)} (${zone})`;
}
