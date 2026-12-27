import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import {
  logMergeObserved,
  logMergePerformed,
  noteMergePerformed,
  resetMergeAttribution,
} from "./merge-attribution.js";

describe("merge attribution", () => {
  let log: MockInstance<typeof console.log>;
  const lines = () => log.mock.calls.map((c) => String(c[0]));

  beforeEach(() => {
    resetMergeAttribution();
    log = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    log.mockRestore();
  });

  it("records the merge button with session, PR, repo and method", () => {
    logMergePerformed({
      owner: "o", repo: "r", prNumber: 7, sessionId: "s1",
      via: "the ShipIt merge button", method: "squash",
    });
    expect(lines()).toEqual([
      "[pr] Merged PR #7 (o/r) for s1 via the ShipIt merge button (squash)",
    ]);
  });

  it("records gh pr merge against the repository it actually named", () => {
    logMergePerformed({
      owner: "other", repo: "proj", prNumber: 12, sessionId: "s2",
      via: "gh pr merge", method: "merge",
    });
    expect(lines()).toEqual([
      "[pr] Merged PR #12 (other/proj) for s2 via gh pr merge (merge)",
    ]);
  });

  it("records an outside merge as observed rather than performed", () => {
    logMergeObserved({ owner: "o", repo: "r", prNumber: 9, sessionId: "s3" });
    expect(lines()).toEqual([
      "[pr-poller] Merged PR #9 (o/r) for s3"
      + " via a merge no ShipIt path recorded (observed, not performed by this orchestrator process)",
    ]);
  });

  it("stays silent when this process performed the merge via a route", () => {
    logMergePerformed({
      owner: "o", repo: "r", prNumber: 7, sessionId: "s1",
      via: "the ShipIt merge button", method: "squash",
    });
    logMergeObserved({ owner: "o", repo: "r", prNumber: 7, sessionId: "s1" });

    expect(lines().filter((l) => l.includes("no ShipIt path recorded"))).toEqual([]);
    expect(lines()).toHaveLength(1);
  });

  it("stays silent when the managed loop noted the merge without logging", () => {
    noteMergePerformed("o", "r", 42);
    logMergeObserved({ owner: "o", repo: "r", prNumber: 42, sessionId: "s1" });

    expect(lines()).toEqual([]);
  });

  it("matches across the casing difference between a remote URL and GitHub's canonical name", () => {
    noteMergePerformed("NikZLabs", "ShipIt", 42);
    logMergeObserved({ owner: "nikzlabs", repo: "shipit", prNumber: 42, sessionId: "s1" });

    expect(lines()).toEqual([]);
  });

  it("does not silence a different PR or a same-numbered PR elsewhere", () => {
    noteMergePerformed("o", "r", 7);
    logMergeObserved({ owner: "o", repo: "r", prNumber: 8, sessionId: "s1" });
    logMergeObserved({ owner: "o", repo: "other", prNumber: 7, sessionId: "s2" });

    expect(lines()).toHaveLength(2);
  });

  it("bounds the memory, evicting oldest first", () => {
    for (let i = 0; i < 300; i++) noteMergePerformed("o", "r", i);

    logMergeObserved({ owner: "o", repo: "r", prNumber: 299, sessionId: "s1" });
    expect(lines()).toEqual([]);

    logMergeObserved({ owner: "o", repo: "r", prNumber: 0, sessionId: "s1" });
    expect(lines()).toHaveLength(1);
  });

  it("shares one greppable prefix across every performed and observed line", () => {
    logMergePerformed({
      owner: "o", repo: "r", prNumber: 1, sessionId: "s1",
      via: "the ShipIt merge button", method: "squash",
    });
    logMergePerformed({
      owner: "o", repo: "r", prNumber: 2, sessionId: "s1",
      via: "gh pr merge", method: "merge",
    });
    logMergeObserved({ owner: "o", repo: "r", prNumber: 3, sessionId: "s1" });

    for (const line of lines()) expect(line).toMatch(/Merged PR #\d+ \(\S+\/\S+\) for \S+ via /);
  });
});
