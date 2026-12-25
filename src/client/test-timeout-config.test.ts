import { describe, it, expect, TestRunner } from "vitest";

// The client and server projects set `testTimeout` separately, so the server test cannot see a
// client-side revert.
describe("vitest testTimeout — client project", () => {
  it("resolves well above the 5000ms default rather than silently falling back to it", () => {
    expect(TestRunner.getCurrentTest()?.timeout).toBeGreaterThanOrEqual(20_000);
  });
});
