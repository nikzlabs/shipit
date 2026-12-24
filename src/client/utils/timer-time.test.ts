import { describe, it, expect } from "vitest";
import { formatCountdown, formatTimerTime, formatTimerTimeSince } from "./timer-time.js";

const NOW = new Date(2026, 11, 24, 13, 48, 0);
const at = (...args: [number, number, number, number, number]) => new Date(...args).toISOString();
const clock = (hour: number, minute: number) =>
  new Date(2026, 0, 1, hour, minute).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

describe("timer times (docs/354-session-timers)", () => {
  it("names the day only when it is not today", () => {
    expect(formatTimerTime(at(2026, 11, 24, 14, 30), NOW.getTime())).toBe(clock(14, 30));
    expect(formatTimerTime(at(2026, 11, 25, 7, 0), NOW.getTime())).toBe(`tomorrow ${clock(7, 0)}`);
    expect(formatTimerTime(at(2026, 11, 23, 7, 0), NOW.getTime())).toBe(`yesterday ${clock(7, 0)}`);
    expect(formatTimerTime(at(2026, 11, 28, 9, 0), NOW.getTime())).toMatch(/28/);
    expect(formatTimerTime(at(2027, 0, 5, 9, 0), NOW.getTime())).toMatch(/2027/);
  });

  it("gives a card a day that stays true", () => {
    const since = NOW.toISOString();
    expect(formatTimerTimeSince(at(2026, 11, 24, 14, 30), since)).toBe(clock(14, 30));
    expect(formatTimerTimeSince(at(2026, 11, 25, 7, 0), since)).toMatch(/25/);
    expect(formatTimerTimeSince(at(2027, 0, 5, 9, 0), since)).toMatch(/2027/);
  });

  it.each([
    [0, "due"], [-60, "due"], [0.5, "in 1 min"], [42, "in 42 min"], [60, "in 1 h"], [65, "in 1 h 5 min"],
    [17 * 60 + 12, "in 17 h"], [47 * 60, "in 47 h"], [3 * 24 * 60 + 5, "in 3 d"],
  ])("counts %d minutes down as %s", (minutes, text) => {
    expect(formatCountdown(new Date(NOW.getTime() + minutes * 60_000).toISOString(), NOW.getTime())).toBe(text);
  });
});
