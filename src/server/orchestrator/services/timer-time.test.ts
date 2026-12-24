import { describe, it, expect } from "vitest";
import { resolveTimerTime } from "./timer-time.js";

const NOW = new Date("2026-12-24T12:00:00.000Z");
const at = (request: Parameters<typeof resolveTimerTime>[0], zone?: string) => {
  const { dueAt, timeZone } = resolveTimerTime(request, zone, NOW);
  return [dueAt.toISOString(), timeZone];
};

describe("resolveTimerTime (docs/354-session-timers reqs 1, 2)", () => {
  it.each([
    ["45m", "2026-12-24T12:45:00.000Z"],
    ["2h", "2026-12-24T14:00:00.000Z"],
    ["1d12h", "2026-12-26T00:00:00.000Z"],
    ["90m", "2026-12-24T13:30:00.000Z"],
    ["400d", "2028-01-28T12:00:00.000Z"],
  ])("takes the duration %s", (duration, expected) => {
    expect(at({ in: duration }, "Europe/Zurich")).toEqual([expected, "Europe/Zurich"]);
  });

  it("reads a time with no zone in the user's zone, and in the named one when there is one", () => {
    expect(at({ at: "2026-12-25 09:00" }, "Europe/Zurich")).toEqual(["2026-12-25T08:00:00.000Z", "Europe/Zurich"]);
    expect(at({ at: "2026-12-25T09:00", timeZone: "America/New_York" }, "Europe/Zurich"))
      .toEqual(["2026-12-25T14:00:00.000Z", "America/New_York"]);
  });

  it("takes a time with an offset as it is", () => {
    expect(at({ at: "2026-12-25T09:00+01:00" })).toEqual(["2026-12-25T08:00:00.000Z", "UTC"]);
    expect(at({ at: "2026-12-25T09:00:00Z" })).toEqual(["2026-12-25T09:00:00.000Z", "UTC"]);
  });

  it.each([
    [{}, /either a duration/],
    [{ in: "1h", at: "2026-12-25 09:00" }, /either a duration/],
    [{ in: "" }, /not a duration/],
    [{ in: "0m" }, /longer than zero/],
    [{ in: "1.5h" }, /not a duration/],
    [{ in: "99999999999d" }, /too far/],
    [{ in: "1h", timeZone: "UTC" }, /--time-zone goes with --at/],
    [{ at: "09:00" }, /not a time/],
    [{ at: "2026-02-30 09:00", timeZone: "UTC" }, /not a date/],
    [{ at: "2027-02-29T09:00+01:00" }, /not a time/],
    [{ at: "9999-12-31T23:59-05:00" }, /not a time|too far/],
    [{ at: "2026-12-25 25:00", timeZone: "UTC" }, /hour/],
    [{ at: "2026-12-25 09:00", timeZone: "Mars/Olympus" }, /Unknown time zone/],
    [{ at: "2026-12-25T09:00Z", timeZone: "UTC" }, /names its offset/],
    [{ at: "2026-12-24 11:59", timeZone: "UTC" }, /already passed.*12:00 there now/],
    [{ at: "2026-12-24T11:59Z" }, /already passed/],
  ])("refuses %o", (request, message) => {
    expect(() => at(request)).toThrow(message);
  });

  it("refuses to guess a zone that it does not know", () => {
    expect(() => at({ at: "2026-12-25 09:00" })).toThrow(/does not know the user's time zone/);
  });
});
