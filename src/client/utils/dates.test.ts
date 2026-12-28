import { describe, it, expect } from "vitest";
import { formatRelativeDate } from "./dates.js";

describe("formatRelativeDate", () => {
  it("returns nothing for a missing or invalid date", () => {
    expect(formatRelativeDate("")).toBe("");
    expect(formatRelativeDate("not a date")).toBe("");
  });

  it("formats a valid date", () => {
    expect(formatRelativeDate(new Date(Date.now() - 3 * 86_400_000).toISOString())).toBe("3d ago");
  });
});
