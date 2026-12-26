import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import { AutoMergeManager, HOLD_SETTLE_MS } from "./auto-merge-manager.js";
import { logMergeObserved, resetMergeAttribution } from "./services/merge-attribution.js";
import type { GitHubAuthManager } from "./github-auth.js";
import type { SessionRunnerInterface } from "./session-runner.js";
import type {
  BranchSyncState,
  BranchSyncStatus,
  PrMergeableState,
  PrReviewDecision,
  PrStatusSummary,
} from "../shared/types/github-types.js";

type ChecksState = PrStatusSummary["checks"]["state"];

function makeSummary(
  checksState: ChecksState,
  mergeable: PrMergeableState,
  reviewDecision: PrReviewDecision = "none",
): PrStatusSummary {
  return {
    prNumber: 42,
    prUrl: "https://github.com/o/r/pull/42",
    prTitle: "docs: update",
    prBody: "",
    prState: "open",
    baseBranch: "main",
    headBranch: "feature",
    insertions: 1,
    deletions: 0,
    checks: { state: checksState, total: 0, passed: 0, failed: 0, pending: 0 },
    mergeable,
    reviewDecision,
    autoMergeEnabled: false,
  } as PrStatusSummary;
}

function makeManager(mergeResult = { success: true, message: "merged" }) {
  const mergePullRequest = vi.fn().mockResolvedValue(mergeResult);
  const githubAuth = { mergePullRequest } as unknown as GitHubAuthManager;
  const onChange = vi.fn();
  const manager = new AutoMergeManager(githubAuth, onChange);
  return { manager, mergePullRequest, onChange };
}

function makeManagerWithRunner(
  runner: { running?: boolean; agentBusy: boolean; sessionHold?: { release(): void } | null } | undefined,
) {
  const mergePullRequest = vi.fn().mockResolvedValue({ success: true, message: "merged" });
  const githubAuth = { mergePullRequest } as unknown as GitHubAuthManager;
  const onChange = vi.fn();
  const box = { runner };
  const manager = new AutoMergeManager(
    githubAuth,
    onChange,
    () => box.runner as unknown as SessionRunnerInterface | undefined,
  );
  return { manager, mergePullRequest, onChange, box };
}

describe("AutoMergeManager.handleManaged", () => {
  it("merges a no-checks PR (checks.state === 'none') and marks it completed — regression", async () => {
    const { manager, mergePullRequest } = makeManager();
    manager.setEnabled("s1", true);
    manager.setManaged("s1", true);

    await manager.handleManaged("s1", makeSummary("none", "mergeable"), "o", "r");

    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    expect(mergePullRequest).toHaveBeenCalledWith("o", "r", 42, "squash", undefined, expect.any(Function));
    const state = manager.get("s1");
    expect(state?.enabled).toBe(true);
    expect(state?.completed).toBe(true);
    expect(state?.error).toBeUndefined();
  });

  it("waits while GitHub still shows the pull request before the one that it was turned on for", async () => {
    const { manager, mergePullRequest } = makeManager();
    manager.setEnabled("s1", true);
    manager.setManaged("s1", true, { prNumber: 43 });

    await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(manager.get("s1")?.enabled).toBe(true);

    await manager.handleManaged("s1", { ...makeSummary("success", "mergeable"), prNumber: 43 }, "o", "r");
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
  });

  it("notices another pull request also after it merged the one before", async () => {
    const { manager } = makeManager();
    manager.setEnabled("s1", true);
    manager.setManaged("s1", true, { prNumber: 41 });
    await manager.handleManaged("s1", { ...makeSummary("success", "mergeable"), prNumber: 41 }, "o", "r");
    vi.useFakeTimers();
    await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");
    vi.advanceTimersByTime(HOLD_SETTLE_MS);
    await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");
    vi.useRealTimers();
    expect(manager.get("s1")?.enabled).toBe(false);
  });

  it("sends one merge when two polls overlap", async () => {
    const { manager, mergePullRequest } = makeManager();
    manager.setEnabled("s1", true);
    manager.setManaged("s1", true, { prNumber: 42 });
    const poll = () => manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");
    await Promise.all([poll(), poll()]);
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
  });

  it("does not merge when auto-merge moved to another pull request while the branch was compared", async () => {
    const mergePullRequest = vi.fn();
    let compared = (_: BranchSyncStatus): void => undefined;
    const manager = new AutoMergeManager(
      { mergePullRequest } as unknown as GitHubAuthManager, vi.fn(), undefined,
      () => new Promise((resolve) => { compared = resolve; }),
    );
    manager.setEnabled("s1", true);
    manager.setManaged("s1", true, { prNumber: 42 });
    const poll = manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");
    manager.setEnabled("s1", false);
    manager.setEnabled("s1", true);
    manager.setManaged("s1", true, { prNumber: 43 });
    compared({ state: "in-sync", ahead: 0, behind: 0 });
    await poll;
    expect(mergePullRequest).not.toHaveBeenCalled();
  });

  it("holds a merge when the session's checkout is not on disk (evicted or archived)", async () => {
    // Without a clone there is no local branch reading at all, and the sync
    // gates read a missing one as "cannot tell, don't block" — so an `ahead`
    // session would merge a remote branch short of its own last commits. An
    // archived session keeps a managed merge armed and has its checkout
    // deleted, so this is reachable.
    const { manager, mergePullRequest } = makeManager();
    manager.setEnabled("s1", true);
    manager.setManaged("s1", true);

    await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r", {
      checkoutMissing: true,
    });

    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(manager.get("s1")?.completed).toBeUndefined();

  });

  describe("a session whose checkout ShipIt removed to save disk space", () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    const gone = { checkoutMissing: true, checkedSha: "a", headSha: "a" };

    it("merges the verified commit, and compares nothing with a clone", async () => {
      const mergePullRequest = vi.fn().mockResolvedValue({ success: true, message: "merged" });
      const resolveSync = vi.fn().mockResolvedValue(undefined);
      const manager = new AutoMergeManager(
        { mergePullRequest } as unknown as GitHubAuthManager, vi.fn(), undefined, resolveSync,
      );
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r", {
        ...gone, publishedBranch: { branch: "feature", sha: "a" },
      });

      expect(resolveSync).not.toHaveBeenCalled();
      expect(mergePullRequest).toHaveBeenCalledWith("o", "r", 42, "squash", "a", expect.any(Function));
    });

    it("turns auto-merge off and says so when the branch is another commit, once that has lasted", async () => {
      const tell = vi.fn(() => true);
      const mergePullRequest = vi.fn();
      const manager = new AutoMergeManager(
        { mergePullRequest } as unknown as GitHubAuthManager, vi.fn(), undefined, undefined, tell,
      );
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);
      const poll = () => manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r", {
        ...gone, publishedBranch: { branch: "feature", sha: "older" },
      });

      await poll();
      expect(manager.get("s1")?.enabled).toBe(true);
      vi.advanceTimersByTime(HOLD_SETTLE_MS);
      await poll();

      expect(manager.get("s1")?.enabled).toBe(false);
      expect(tell).toHaveBeenCalledExactlyOnceWith("s1", expect.stringContaining("Auto-merge is now off"));
      expect(mergePullRequest).not.toHaveBeenCalled();
    });

    it("does not merge a session that is opened before a mismatch has lasted", async () => {
      const tell = vi.fn(() => true);
      const mergePullRequest = vi.fn();
      const manager = new AutoMergeManager(
        { mergePullRequest } as unknown as GitHubAuthManager, vi.fn(), undefined, undefined, tell,
      );
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);
      await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r", {
        ...gone, publishedBranch: { branch: "feature", sha: "older" },
      });
      await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r", { checkedSha: "a", headSha: "a" });

      expect(mergePullRequest).not.toHaveBeenCalled();
      expect(manager.get("s1")?.enabled).toBe(false);
      expect(tell).toHaveBeenCalledTimes(1);
    });
  });

  describe("the message for an archived session", () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    const base = {
      checkoutMissing: true, archived: true, checkedSha: "a", headSha: "a",
      publishedBranch: { branch: "feature", sha: "a" },
    };
    function archived(onArchivedHold: (sessionId: string, message: string) => boolean) {
      const manager = new AutoMergeManager(
        { mergePullRequest: vi.fn() } as unknown as GitHubAuthManager, vi.fn(), undefined, undefined, onArchivedHold,
      );
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);
      return {
        manager,
        poll: async (summary: PrStatusSummary, opts: Partial<typeof base> = {}) => {
          await manager.handleManaged("s1", summary, "o", "r", { ...base, ...opts });
          vi.advanceTimersByTime(HOLD_SETTLE_MS);
        },
      };
    }

    it("is not delivered late once the checks passed, also while mergeability is unknown", async () => {
      const { manager, poll } = archived(() => false);
      await poll(makeSummary("failure", "mergeable"));
      await poll(makeSummary("failure", "mergeable"));
      await poll(makeSummary("success", "unknown"));
      expect(manager.takeUndeliveredHolds()).toEqual([]);
    });

    it("comes once, although a poll in between shows the checks of an older commit", async () => {
      const tell = vi.fn(() => true);
      const { poll } = archived(tell);
      await poll(makeSummary("failure", "mergeable"));
      await poll(makeSummary("failure", "mergeable"));
      await poll(makeSummary("success", "mergeable"), { checkedSha: "old" });
      await poll(makeSummary("failure", "mergeable"));
      await poll(makeSummary("failure", "mergeable"));
      expect(tell).toHaveBeenCalledTimes(1);
    });

    it("comes once, although one poll shows an older head", async () => {
      const tell = vi.fn(() => false);
      const { manager, poll } = archived(tell);
      await poll(makeSummary("failure", "mergeable"));
      await poll(makeSummary("failure", "mergeable"));
      await poll(makeSummary("failure", "mergeable"), { checkedSha: "old", headSha: "old" });
      await poll(makeSummary("failure", "mergeable"));
      await poll(makeSummary("failure", "mergeable"));
      expect(tell).toHaveBeenCalledTimes(1);
      expect(manager.takeUndeliveredHolds()).toHaveLength(1);
    });

    it("comes for changes that a reviewer asked for", async () => {
      const tell = vi.fn(() => true);
      const { poll } = archived(tell);
      await poll(makeSummary("success", "mergeable", "changes_requested"));
      await poll(makeSummary("success", "mergeable", "changes_requested"));
      expect(tell).toHaveBeenCalledExactlyOnceWith("s1", expect.stringContaining("asked for changes"));
    });

    it("is tried again when it could not be saved", async () => {
      const tell = vi.fn(() => true).mockImplementationOnce(() => { throw new Error("disk full"); });
      const { poll } = archived(tell);
      await poll(makeSummary("failure", "mergeable"));
      await expect(poll(makeSummary("failure", "mergeable"))).rejects.toThrow("disk full");
      await poll(makeSummary("failure", "mergeable"));
      await poll(makeSummary("failure", "mergeable"));
      expect(tell).toHaveBeenCalledTimes(2);
    });
  });

  it("tells an archived session's user of a conflict once, although GitHub works it out again", async () => {
    vi.useFakeTimers();
    try {
      const onArchivedHold = vi.fn(() => true);
      const manager = new AutoMergeManager(
        { mergePullRequest: vi.fn() } as unknown as GitHubAuthManager, vi.fn(), undefined, undefined, onArchivedHold,
      );
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);
      const opts = {
        checkoutMissing: true, archived: true, checkedSha: "a", headSha: "a",
        publishedBranch: { branch: "feature", sha: "a" },
      };
      for (const mergeable of ["conflicting", "conflicting", "unknown", "conflicting", "conflicting"] as const) {
        await manager.handleManaged("s1", makeSummary("success", mergeable), "o", "r", opts);
        vi.advanceTimersByTime(HOLD_SETTLE_MS);
      }
      expect(onArchivedHold).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps auto-merge owning the session after a successful merge and does not re-merge", async () => {
    const { manager, mergePullRequest, onChange } = makeManager();
    manager.setEnabled("s1", true);
    manager.setManaged("s1", true);

    await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    expect(manager.get("s1")?.enabled).toBe(true);

    onChange.mockClear();
    await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");

    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    expect(manager.get("s1")?.enabled).toBe(true);
    expect(manager.get("s1")?.completed).toBe(true);
  });

  it("defers a no-checks PR while mergeability is 'unknown' (does NOT merge)", async () => {
    const { manager, mergePullRequest } = makeManager();
    manager.setEnabled("s1", true);
    manager.setManaged("s1", true);

    await manager.handleManaged("s1", makeSummary("none", "unknown"), "o", "r");

    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(manager.get("s1")?.enabled).toBe(true);
  });

  it("merges only the commit that the checks describe", async () => {
    const { manager, mergePullRequest } = makeManager();
    manager.setEnabled("s1", true);
    manager.setManaged("s1", true);

    await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r", { checkedSha: "a", headSha: "b" });
    expect(mergePullRequest).not.toHaveBeenCalled();

    await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r", { checkedSha: "b", headSha: "b" });
    expect(mergePullRequest).toHaveBeenCalledWith("o", "r", 42, "squash", "b", expect.any(Function));
  });

  it("does NOT merge while checks are pending", async () => {
    const { manager, mergePullRequest } = makeManager();
    manager.setEnabled("s1", true);
    manager.setManaged("s1", true);

    await manager.handleManaged("s1", makeSummary("pending", "mergeable"), "o", "r");

    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(manager.get("s1")?.enabled).toBe(true);
  });

  it("does NOT merge when checks failed", async () => {
    const { manager, mergePullRequest } = makeManager();
    manager.setEnabled("s1", true);
    manager.setManaged("s1", true);

    await manager.handleManaged("s1", makeSummary("failure", "mergeable"), "o", "r");

    expect(mergePullRequest).not.toHaveBeenCalled();
  });

  it("still merges when checks pass (checks.state === 'success') — unchanged behavior", async () => {
    const { manager, mergePullRequest } = makeManager();
    manager.setEnabled("s1", true);
    manager.setManaged("s1", true);

    await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");

    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    expect(manager.get("s1")?.completed).toBe(true);
  });

  it.each(["review_required", "changes_requested"] as const)(
    "does NOT merge when reviewDecision is %s, even with CI green",
    async (reviewDecision) => {
      const { manager, mergePullRequest } = makeManager();
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      await manager.handleManaged("s1", makeSummary("success", "mergeable", reviewDecision), "o", "r");

      expect(mergePullRequest).not.toHaveBeenCalled();
      expect(manager.get("s1")?.error).toBeUndefined();
      expect(manager.get("s1")?.enabled).toBe(true);
    },
  );

  it("merges when reviewDecision is 'approved' and CI passes", async () => {
    const { manager, mergePullRequest } = makeManager();
    manager.setEnabled("s1", true);
    manager.setManaged("s1", true);

    await manager.handleManaged("s1", makeSummary("success", "mergeable", "approved"), "o", "r");

    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    expect(manager.get("s1")?.completed).toBe(true);
  });

  it("does NOT merge a conflicting PR and sets no sticky error", async () => {
    const { manager, mergePullRequest } = makeManager();
    manager.setEnabled("s1", true);
    manager.setManaged("s1", true);

    await manager.handleManaged("s1", makeSummary("none", "conflicting"), "o", "r");

    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(manager.get("s1")?.error).toBeUndefined();
    expect(manager.get("s1")?.enabled).toBe(true);
  });

  it("clears a stale error when a conflict appears", async () => {
    const { manager, mergePullRequest } = makeManager();
    manager.setEnabled("s1", true);
    manager.setManaged("s1", true);
    const state = manager.get("s1");
    if (state) state.error = { code: "no_branch_protection", message: "stale", settingsUrl: "u" };

    await manager.handleManaged("s1", makeSummary("none", "conflicting"), "o", "r");

    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(manager.get("s1")?.error).toBeUndefined();
  });

  describe("branch-sync gate", () => {
    const withSync = (state: BranchSyncState, ahead: number, behind: number) => ({
      ...makeSummary("success", "mergeable"),
      branchSync: { state, ahead, behind },
    });

    it.each([
      ["ahead", withSync("ahead", 2, 0)],
      ["diverged", withSync("diverged", 1, 1)],
    ])("does NOT merge when the local branch is %s of the remote", async (_state, summary) => {
      const { manager, mergePullRequest } = makeManager();
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      await manager.handleManaged("s1", summary, "o", "r");

      expect(mergePullRequest).not.toHaveBeenCalled();
      expect(manager.get("s1")?.error).toBeUndefined();
      expect(manager.get("s1")?.enabled).toBe(true);
      expect(manager.get("s1")?.completed).toBeUndefined();
    });

    it("merges when the remote is AHEAD of local — the PR is a superset, nothing is lost", async () => {
      const { manager, mergePullRequest } = makeManager();
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      await manager.handleManaged("s1", withSync("behind", 0, 3), "o", "r");

      expect(mergePullRequest).toHaveBeenCalledTimes(1);
    });

    it("merges when the POLL-TIME sync state is unknown — that reading is stale by design", async () => {
      const { manager, mergePullRequest } = makeManager();
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");

      expect(mergePullRequest).toHaveBeenCalledTimes(1);
    });

    it("asks the remote before merging, and holds when the local reading was stale", async () => {
      const mergePullRequest = vi.fn().mockResolvedValue({ success: true, message: "merged" });
      const manager = new AutoMergeManager(
        { mergePullRequest } as unknown as GitHubAuthManager,
        vi.fn(),
        undefined,
        async () => ({ state: "diverged", ahead: 1, behind: 1 }),
      );
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      await manager.handleManaged("s1", withSync("in-sync", 0, 0), "o", "r");

      expect(mergePullRequest).not.toHaveBeenCalled();
    });

    it("merges when the fresh read confirms the branch is current", async () => {
      const mergePullRequest = vi.fn().mockResolvedValue({ success: true, message: "merged" });
      const resolveSync = vi.fn().mockResolvedValue({ state: "in-sync", ahead: 0, behind: 0 });
      const manager = new AutoMergeManager(
        { mergePullRequest } as unknown as GitHubAuthManager,
        vi.fn(),
        undefined,
        resolveSync,
      );
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      await manager.handleManaged("s1", withSync("in-sync", 0, 0), "o", "r");

      expect(mergePullRequest).toHaveBeenCalledTimes(1);
      expect(resolveSync).toHaveBeenCalledWith("s1", "feature");
    });

    it.each<[string, (manager: AutoMergeManager, box: { runner?: { agentBusy: boolean; sessionHold?: object } }) => void]>([
      ["the user turns auto-merge off", (manager) => { manager.setEnabled("s1", false); }],
      ["the user picks another merge method", (manager) => { manager.setMergeMethod("s1", "rebase"); }],
      ["the session is deleted", (manager) => { manager.delete("s1"); }],
      ["a turn starts", (_manager, box) => { box.runner = { agentBusy: true }; }],
      ["a branch rewrite takes the session", (_manager, box) => { box.runner = { agentBusy: false, sessionHold: {} }; }],
    ])("does not merge when %s during the fetch", async (_what, change) => {
      const mergePullRequest = vi.fn().mockResolvedValue({ success: true, message: "merged" });
      const box: { runner?: { agentBusy: boolean; sessionHold?: object } } = { runner: { agentBusy: false } };
      const manager: AutoMergeManager = new AutoMergeManager(
        { mergePullRequest } as unknown as GitHubAuthManager,
        vi.fn(),
        () => box.runner as unknown as SessionRunnerInterface | undefined,
        async () => {
          change(manager, box);
          return { state: "in-sync", ahead: 0, behind: 0 };
        },
      );
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      await manager.handleManaged("s1", withSync("in-sync", 0, 0), "o", "r");

      expect(mergePullRequest).not.toHaveBeenCalled();
    });

    it("withdraws the merge, without an error, when a turn starts while the pull request is read", async () => {
      const box = { agentBusy: false };
      const mergePullRequest = vi.fn(async (...args: unknown[]) => {
        box.agentBusy = true;
        const refusal = (args[5] as () => string | null)();
        return refusal ? { success: false, message: refusal } : { success: true, message: "merged" };
      });
      const manager = new AutoMergeManager(
        { mergePullRequest } as unknown as GitHubAuthManager,
        vi.fn(),
        () => box as unknown as SessionRunnerInterface,
      );
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      await manager.handleManaged("s1", withSync("in-sync", 0, 0), "o", "r");

      expect(manager.get("s1")?.completed).toBeUndefined();
      expect(manager.get("s1")?.error).toBeUndefined();
    });

    // The live gate is the last reading before an irreversible merge, and every
    // cause of "cannot tell" clears on a later poll — a hold costs one poll
    // interval. The one non-ordinary cause, a failed fetch, is correlated with
    // the very outage that leaves commits unpushed.
    it.each([
      ["it throws (the fetch failed)", async () => { throw new Error("remote unreachable"); }],
      ["it answers nothing (no clone, detached HEAD, no tracking ref)", async () => undefined],
    ])("holds when the fresh read cannot be taken: %s", async (_why, resolveSync) => {
      const mergePullRequest = vi.fn().mockResolvedValue({ success: true, message: "merged" });
      const manager = new AutoMergeManager(
        { mergePullRequest } as unknown as GitHubAuthManager,
        vi.fn(),
        undefined,
        resolveSync,
      );
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      // The poll-time reading says the branch is current: only the live gate can hold this.
      await manager.handleManaged("s1", withSync("in-sync", 0, 0), "o", "r");

      expect(mergePullRequest).not.toHaveBeenCalled();
      expect(manager.get("s1")?.completed).toBeUndefined();
      expect(manager.get("s1")?.error).toBeUndefined();
    });

    it("merges on a later poll once the live read answers again — the hold is not terminal", async () => {
      const mergePullRequest = vi.fn().mockResolvedValue({ success: true, message: "merged" });
      const answer: { value: BranchSyncStatus | undefined } = { value: undefined };
      const manager = new AutoMergeManager(
        { mergePullRequest } as unknown as GitHubAuthManager,
        vi.fn(),
        undefined,
        async () => answer.value,
      );
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      await manager.handleManaged("s1", withSync("in-sync", 0, 0), "o", "r");
      expect(mergePullRequest).not.toHaveBeenCalled();

      answer.value = { state: "in-sync", ahead: 0, behind: 0 };
      await manager.handleManaged("s1", withSync("in-sync", 0, 0), "o", "r");
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
    });

    it("merges once the push lands, with no user action in between", async () => {
      const { manager, mergePullRequest } = makeManager();
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      await manager.handleManaged("s1", withSync("ahead", 1, 0), "o", "r");
      expect(mergePullRequest).not.toHaveBeenCalled();

      await manager.handleManaged("s1", withSync("in-sync", 0, 0), "o", "r");
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
    });
  });

  describe("busy gate", () => {
    it("does NOT merge a green, mergeable PR while the session's agent is busy", async () => {
      const { manager, mergePullRequest } = makeManagerWithRunner({ running: true, agentBusy: true });
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");

      expect(mergePullRequest).not.toHaveBeenCalled();
      expect(manager.get("s1")?.error).toBeUndefined();
      expect(manager.get("s1")?.enabled).toBe(true);
      expect(manager.get("s1")?.completed).toBeUndefined();
    });

    it("holds the merge when the turn has ended but the agent is still working", async () => {
      const { manager, mergePullRequest } = makeManagerWithRunner({ running: false, agentBusy: true });
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");

      expect(mergePullRequest).not.toHaveBeenCalled();
    });

    it("merges the same PR on a later tick once the session goes idle", async () => {
      const { manager, mergePullRequest, box } = makeManagerWithRunner({ running: true, agentBusy: true });
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");
      expect(mergePullRequest).not.toHaveBeenCalled();

      box.runner = { running: false, agentBusy: false };
      await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");

      expect(mergePullRequest).toHaveBeenCalledTimes(1);
      expect(manager.get("s1")?.completed).toBe(true);
    });

    it("merges when no runner registry is wired at all", async () => {
      const { manager, mergePullRequest } = makeManager();
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");

      expect(mergePullRequest).toHaveBeenCalledTimes(1);
    });

    it("holds the merge while a flow holds the session (rebase / force-push)", async () => {
      const { manager, mergePullRequest } = makeManagerWithRunner({
        running: false,
        agentBusy: false,
        sessionHold: { release: () => {} },
      });
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");

      expect(mergePullRequest).not.toHaveBeenCalled();
    });

    it("logs the hold again on a second busy episode", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => { /* silence */ });
      try {
        const box: { runner: { running: boolean; agentBusy: boolean } } = {
          runner: { running: true, agentBusy: true },
        };
        const manager = new AutoMergeManager(
          { mergePullRequest: vi.fn().mockResolvedValue({ success: false, message: "nope" }) } as unknown as GitHubAuthManager,
          vi.fn(),
          () => box.runner as unknown as SessionRunnerInterface,
        );
        manager.setEnabled("s1", true);
        manager.setManaged("s1", true);
        const holds = () => log.mock.calls.filter((c) => String(c[0]).includes("agent busy")).length;

        await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");
        expect(holds()).toBe(1);

        box.runner = { running: false, agentBusy: false };
        await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");

        box.runner = { running: true, agentBusy: true };
        await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");
        expect(holds()).toBe(2);
      } finally {
        log.mockRestore();
      }
    });

    it("merges when the session has no runner (container reclaimed, session gone)", async () => {
      const { manager, mergePullRequest } = makeManagerWithRunner(undefined);
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");

      expect(mergePullRequest).toHaveBeenCalledTimes(1);
    });
  });

  it("logs the hold again after auto-merge is toggled off and back on", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => { /* silence */ });
    try {
      const { manager } = makeManagerWithRunner({ running: true, agentBusy: true });
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);

      await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");
      const holds = () => log.mock.calls.filter((c) => String(c[0]).includes("Holding merge")).length;
      expect(holds()).toBe(1);

      await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");
      expect(holds()).toBe(1);

      manager.setEnabled("s1", false);
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true);
      await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");

      expect(holds()).toBe(2);
    } finally {
      log.mockRestore();
    }
  });

  describe("managedReason", () => {
    it("defaults to native-unavailable so the pre-existing fallback is unchanged", () => {
      const { manager } = makeManager();
      manager.setManaged("s1", true, { settingsUrl: "u", reason: "Allow auto-merge is off" });

      expect(manager.get("s1")?.managedReason).toBe("native-unavailable");
    });

    it("records session-live without a settings URL or GitHub error", () => {
      const { manager } = makeManager();
      manager.setManaged("s1", true, { managedReason: "session-live" });

      const state = manager.get("s1");
      expect(state?.managed).toBe(true);
      expect(state?.managedReason).toBe("session-live");
      expect(state?.settingsUrl).toBeUndefined();
      expect(state?.reason).toBeUndefined();
    });

    it("clears the reason when auto-merge is turned off", () => {
      const { manager } = makeManager();
      manager.setEnabled("s1", true);
      manager.setManaged("s1", true, { managedReason: "session-live" });

      manager.setEnabled("s1", false);

      expect(manager.get("s1")?.managed).toBe(false);
      expect(manager.get("s1")?.managedReason).toBeUndefined();
    });
  });

  it("ignores PRs that are not managed+enabled", async () => {
    const { manager, mergePullRequest } = makeManager();
    manager.setEnabled("s1", true);

    await manager.handleManaged("s1", makeSummary("none", "mergeable"), "o", "r");

    expect(mergePullRequest).not.toHaveBeenCalled();
  });

  describe("the merge record", () => {
    it("names the session, the PR, the repo, the method and the managed reason", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => { /* silence */ });
      try {
        const { manager } = makeManager();
        manager.setEnabled("s1", true);
        manager.setManaged("s1", true, { managedReason: "session-live" });

        await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");

        const merged = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("Merged PR #"));
        expect(merged).toEqual([
          "[auto-merge] Merged PR #42 (o/r) for s1 via managed merge (squash, reason=session-live)",
        ]);
        expect(merged[0]).toMatch(/Merged PR #\d+ \(\S+\/\S+\) for \S+ via /);
      } finally {
        log.mockRestore();
      }
    });

    it("silences the poller's observation of the merge it just performed", async () => {
      resetMergeAttribution();
      const log = vi.spyOn(console, "log").mockImplementation(() => { /* silence */ });
      try {
        const { manager } = makeManager();
        manager.setEnabled("s1", true);
        manager.setManaged("s1", true);

        await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");
        logMergeObserved({ owner: "o", repo: "r", prNumber: 42, sessionId: "s1" });

        expect(log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("no ShipIt path recorded")))
          .toEqual([]);
      } finally {
        log.mockRestore();
      }
    });

    it("records nothing when the merge fails", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => { /* silence */ });
      try {
        const { manager } = makeManager({ success: false, message: "no" });
        manager.setEnabled("s1", true);
        manager.setManaged("s1", true);

        await manager.handleManaged("s1", makeSummary("success", "mergeable"), "o", "r");

        expect(log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("Merged PR #"))).toEqual([]);
      } finally {
        log.mockRestore();
      }
    });
  });
});
