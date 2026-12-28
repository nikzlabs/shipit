import { describe, expect, it } from "vitest";
import { labelDotColor, labelHue } from "./issue-label-color.js";

describe("labelHue", () => {
  it("differentiates distinct names", () => {
    expect(labelHue("bug")).not.toBe(labelHue("feature"));
  });

  it("always returns a hue in [0, 360)", () => {
    for (const name of ["", "a", "infra", "needs triage", "P0", "🚀 launch"]) {
      const hue = labelHue(name);
      expect(hue).toBeGreaterThanOrEqual(0);
      expect(hue).toBeLessThan(360);
    }
  });
});

describe("labelDotColor", () => {
  it("gives a name the same color in every session", () => {
    // By hand: "ab" is 97 * 31 + 98 = 3105, and 3105 % 360 = 225.
    expect(labelDotColor("ab")).toBe("hsl(225 60% 55%)");
  });
});
