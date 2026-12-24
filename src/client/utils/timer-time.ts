const MINUTE_MS = 60_000;

function dayStart(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function clock(at: Date): string {
  return at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** For a card, which stays in the chat: "14:30" on the day of `since`, else "Dec 28, 09:00". */
export function formatTimerTimeSince(iso: string, since: string | number): string {
  const [at, from] = [new Date(iso), new Date(since)];
  if (dayStart(at) === dayStart(from)) return clock(at);
  const sameYear = at.getFullYear() === from.getFullYear();
  const day = at.toLocaleDateString([], { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
  return `${day}, ${clock(at)}`;
}

/** The same for a line that is drawn again as time passes, so the days beside today have a name. */
export function formatTimerTime(iso: string, now: number): string {
  const at = new Date(iso);
  const days = Math.round((dayStart(at) - dayStart(new Date(now))) / (24 * 60 * MINUTE_MS));
  if (days === 1) return `tomorrow ${clock(at)}`;
  if (days === -1) return `yesterday ${clock(at)}`;
  return formatTimerTimeSince(iso, now);
}

/** "in 42 min", "in 1 h 5 min", "in 17 h", "in 3 d", and "due" once the time has come. */
export function formatCountdown(iso: string, now: number): string {
  const ms = Date.parse(iso) - now;
  if (ms <= 0) return "due";
  const minutes = Math.ceil(ms / MINUTE_MS);
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 10) return minutes % 60 ? `in ${hours} h ${minutes % 60} min` : `in ${hours} h`;
  if (hours < 48) return `in ${hours} h`;
  return `in ${Math.floor(hours / 24)} d`;
}
